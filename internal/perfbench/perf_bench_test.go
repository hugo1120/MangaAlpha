package perfbench

import (
	"os"
	"path/filepath"
	"testing"
)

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
	for _, scenario := range []string{"library", "series", "book", "reading"} {
		b.Run(scenario, func(b *testing.B) {
			for _, c := range cases {
				if c.scenario != scenario {
					continue
				}
				benchmarkHTTPCase(b, server, c, false)
				if c.kind == archiveIndex || c.scenario == "library" {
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
