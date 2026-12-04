package perfbench

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"unsafe"

	"modernc.org/libc"
	sqlite "modernc.org/sqlite/lib"
)

var adminStatusRollups, adminCacheRollups atomic.Int64

func countAdminRollups(_ *libc.TLS, event uint32, _, _, detail uintptr) int32 {
	if event == sqlite.SQLITE_TRACE_STMT {
		query := strings.TrimSpace(libc.GoString(detail))
		switch {
		case strings.HasPrefix(query, "SELECT (SELECT count(*) FROM zip_indexes)"):
			adminStatusRollups.Add(1)
		case query == "SELECT count(*) FROM zip_indexes":
			adminCacheRollups.Add(1)
		}
	}
	return 0
}

func checkAdminColdResets(t *testing.T, dir string, m Manifest) {
	t.Helper()
	ctx := t.Context()
	b, closeServer, err := openBenchServer(ctx, dir, m)
	if err != nil {
		t.Fatal(err)
	}
	defer closeServer()

	// Pin the pool to one instrumented SQLite connection for the whole test.
	db := b.store.DB()
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	conn, err := db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	err = conn.Raw(func(raw any) error {
		// The modernc driver exposes the connection via Raw but has no trace wrapper.
		driverConn := reflect.ValueOf(raw).Elem()
		handle, tlsField := driverConn.FieldByName("db"), driverConn.FieldByName("tls")
		if !handle.IsValid() || handle.Kind() != reflect.Uintptr ||
			!tlsField.IsValid() || tlsField.Type() != reflect.TypeFor[*libc.TLS]() {
			return fmt.Errorf("modernc SQLite connection layout changed")
		}
		callback := countAdminRollups
		p := *(*uintptr)(unsafe.Pointer(&callback))
		tls := (*libc.TLS)(tlsField.UnsafePointer())
		if rc := sqlite.Xsqlite3_trace_v2(tls, uintptr(handle.Uint()), sqlite.SQLITE_TRACE_STMT, p, 0); rc != sqlite.SQLITE_OK {
			return fmt.Errorf("sqlite3_trace_v2 returned %d", rc)
		}
		return nil
	})
	if closeErr := conn.Close(); err != nil || closeErr != nil {
		t.Fatalf("set up SQL tracing: %v, close connection: %v", err, closeErr)
	}

	for _, c := range httpCases(m.Slots) {
		if c.scenario != "admin" || (c.name != "status" && c.name != "cache") {
			continue
		}
		t.Run(c.name, func(t *testing.T) {
			rollups := &adminStatusRollups
			if c.name == "cache" {
				rollups = &adminCacheRollups
			}
			path := c.paths[0]
			for round := 1; round <= 3; round++ {
				before := rollups.Load()
				if err := b.reset(t.Context(), c); err != nil {
					t.Fatal(err)
				}
				getFixture(t, b, path, false, http.StatusOK)
				if got := rollups.Load() - before; got != 1 {
					t.Fatalf("cold round %d executed %d SQL aggregates, want 1", round, got)
				}
				getFixture(t, b, path, false, http.StatusOK)
				if got := rollups.Load() - before - 1; got != 0 {
					t.Fatalf("warm request in round %d executed %d SQL aggregates, want 0", round, got)
				}
			}
		})
	}
}

func checkAdminHTTPCases(t *testing.T, server *benchServer, slots Slots) {
	t.Helper()
	for _, c := range httpCases(slots) {
		if c.scenario != "admin" {
			continue
		}
		t.Run(c.name, func(t *testing.T) {
			getFixture(t, server, c.paths[0], true, http.StatusForbidden)
			for _, cold := range []bool{true, false} {
				const rounds = 2
				samples, err := measureRounds(t.Context(), server, c, cold, rounds)
				if err != nil {
					t.Fatal(err)
				}
				result, failures := summarize(c, false, cold, samples)
				if want := rounds * len(c.paths); failures != 0 || result.StatusCodes[http.StatusOK] != want {
					t.Fatalf("%s responses: %v, want HTTP 200 × %d", result.CacheState, result.StatusCodes, want)
				}
			}
		})
	}
}

func BenchmarkPerf(b *testing.B) {
	scale := os.Getenv("FK115_PERF_SCALE")
	dir := filepath.Join(b.TempDir(), "fixture")
	m, err := Generate(b.Context(), Options{Scale: scale, Seed: DefaultSeed, OutDir: dir})
	if err != nil {
		b.Fatal(err)
	}
	server, closeServer, err := openBenchServer(b.Context(), dir, m)
	if err != nil {
		b.Fatal(err)
	}
	defer closeServer()
	cases := httpCases(m.Slots)
	for _, scenario := range []string{"admin", "library", "series", "book", "reading"} {
		b.Run(scenario, func(b *testing.B) {
			for _, c := range cases {
				if c.scenario != scenario {
					continue
				}
				benchmarkHTTPCase(b, server, c, false)
				if c.kind == archiveIndex || c.scenario == "admin" || c.scenario == "library" {
					benchmarkHTTPCase(b, server, c, true)
				}
			}
		})
	}
}

func benchmarkHTTPCase(b *testing.B, server *benchServer, c httpCase, cold bool) {
	name := c.name
	if cold {
		name += "-cold"
	} else if c.kind == archiveIndex {
		name += "-hot"
	}
	b.Run(name, func(b *testing.B) {
		if !cold {
			for _, path := range c.paths {
				r, err := server.measure(b.Context(), c, path)
				if err != nil || r.unexpected {
					b.Fatalf("warmup %s: HTTP %d, %v", path, r.status, err)
				}
			}
		}
		b.ReportAllocs()
		i := 0
		for b.Loop() {
			if cold {
				b.StopTimer()
				if err := server.reset(b.Context(), c); err != nil {
					b.Fatal(err)
				}
				b.StartTimer()
			}
			path := c.paths[i%len(c.paths)]
			r, err := server.measure(b.Context(), c, path)
			if err != nil || r.unexpected {
				b.Fatalf("measure %s: HTTP %d, %v", path, r.status, err)
			}
			i++
		}
	})
}
