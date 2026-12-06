package archive

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image/color"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/xJogger/fake-komga-115/internal/cache"
	"github.com/xJogger/fake-komga-115/internal/database"
	"github.com/xJogger/fake-komga-115/internal/diagnostics"
	"github.com/xJogger/fake-komga-115/internal/oneonefive"
	"github.com/xJogger/fake-komga-115/internal/webdav"
)

func TestShared115RangeTransportPoolDefaults(t *testing.T) {
	tr := shared115RangeTransport()
	if tr == nil {
		t.Fatal("shared115RangeTransport() returned nil")
	}
	if tr.MaxIdleConns < 64 {
		t.Fatalf("MaxIdleConns=%d, want >= 64", tr.MaxIdleConns)
	}
	if tr.MaxIdleConnsPerHost != 16 {
		t.Fatalf("MaxIdleConnsPerHost=%d, want 16", tr.MaxIdleConnsPerHost)
	}
	if tr.IdleConnTimeout != 90*time.Second {
		t.Fatalf("IdleConnTimeout=%v, want 90s", tr.IdleConnTimeout)
	}
	if got := shared115RangeTransport(); got != tr {
		t.Fatal("expected shared115RangeTransport() to return singleton transport instance")
	}
}

func TestRemoteReader115DownURLSingleflightReuseNegCacheAndDrain(t *testing.T) {
	dir := t.TempDir()
	store, err := database.Open(filepath.Join(dir, "catalog.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	cm, err := cache.New(store, filepath.Join(dir, "cache"))
	if err != nil {
		t.Fatal(err)
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	client := oneonefive.New(store, logger)

	payload := bytes.Repeat([]byte("0123456789abcdef"), 256) // 4096 bytes
	ctx := context.Background()
	if err := store.UpsertLibrary(ctx, database.Library{
		ID: "lib115", Name: "115", ProviderType: database.Provider115, RootCID: "0", Enabled: true,
	}); err != nil {
		t.Fatal(err)
	}
	nowStr := time.Now().UTC().Format(time.RFC3339Nano)
	if _, err := store.DB().ExecContext(ctx, `
INSERT INTO series(id,library_id,cid,name,relative_path,books_count,created_at,updated_at,seen_scan_id)
VALUES('s1','lib115','cid1','S1','S1',1,?,?,'scan')`, nowStr, nowStr); err != nil {
		t.Fatal(err)
	}
	if _, err := store.DB().ExecContext(ctx, `
INSERT INTO books(id,series_id,library_id,file_id,parent_cid,name,size,pick_code,sha1,number_sort,created_at,updated_at,seen_scan_id)
VALUES('b1','s1','lib115','fid1','cid1','b1.cbz',?,'pick_sf','sha1_sf',1,?,?,'scan')`,
		len(payload), nowStr, nowStr); err != nil {
		t.Fatal(err)
	}
	book, err := store.BookByID(ctx, "b1")
	if err != nil {
		t.Fatal(err)
	}

	var (
		connMu      sync.Mutex
		remoteAddrs = make(map[string]int)
		staleReject atomic.Bool
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		connMu.Lock()
		remoteAddrs[r.RemoteAddr]++
		connMu.Unlock()

		if r.URL.Path == "/stale" && staleReject.Load() {
			w.WriteHeader(http.StatusForbidden)
			// 2 KiB non-206 body: must be drained before Close so HTTP/1.1 keep-alive connection is reused.
			_, _ = w.Write(bytes.Repeat([]byte("forbidden-body-"), 128))
			return
		}
		start, end, ok := parseRangeHeader(r.Header.Get("Range"), int64(len(payload)))
		if !ok {
			http.Error(w, "range required", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(payload)))
		w.WriteHeader(http.StatusPartialContent)
		_, _ = w.Write(payload[start : end+1])
	}))
	defer srv.Close()

	t.Run("cross-request singleflight, conditional reuse, and non-206 body drain", func(t *testing.T) {
		coord := newDownURLCoordinator()
		var downURLCalls atomic.Int32
		entered := make(chan struct{}, 2)
		release := make(chan struct{})
		currentPath := "/stale"
		var pathMu sync.Mutex

		fetchHook := func(_ context.Context, _, _, ua string) (oneonefive.Download, error) {
			n := downURLCalls.Add(1)
			if n == 1 {
				entered <- struct{}{}
				<-release
			}
			pathMu.Lock()
			p := currentPath
			pathMu.Unlock()
			return oneonefive.Download{URL: srv.URL + p, UserAgent: ua}, nil
		}

		// Two separate RemoteReaderAt instances sharing store/client/coord read different blocks concurrently.
		r1 := NewRemoteReaderAtWithBlockSize(ctx, book, store, client, cm, logger, 1024)
		r1.coord = coord
		r1.fetchDownURL = fetchHook
		r2 := NewRemoteReaderAtWithBlockSize(ctx, book, store, client, cm, logger, 1024)
		r2.coord = coord
		r2.fetchDownURL = fetchHook

		var wg sync.WaitGroup
		errCh := make(chan error, 2)
		wg.Add(2)
		go func() {
			defer wg.Done()
			buf := make([]byte, 16)
			_, err := r1.ReadAt(buf, 0)
			errCh <- err
		}()
		<-entered // r1 is in-flight inside singleflight
		go func() {
			defer wg.Done()
			buf := make([]byte, 16)
			_, err := r2.ReadAt(buf, 1024)
			errCh <- err
		}()
		time.Sleep(30 * time.Millisecond)
		close(release)
		wg.Wait()
		close(errCh)
		for err := range errCh {
			if err != nil {
				t.Fatalf("concurrent ReadAt failed: %v", err)
			}
		}
		if got := downURLCalls.Load(); got != 1 {
			t.Fatalf("expected cross-request singleflight to call DownloadURL once, got %d", got)
		}

		// Now /stale returns 403 with a 2KiB body and refresh yields /fresh.
		staleReject.Store(true)
		pathMu.Lock()
		currentPath = "/fresh"
		pathMu.Unlock()

		// Use dedicated transport on r1 to verify TCP keep-alive reuse after 403 body drain.
		tr := newShared115RangeTransport()
		defer tr.CloseIdleConnections()
		tr.MaxConnsPerHost = 1
		r1.http = &http.Client{Timeout: 10 * time.Second, Transport: tr}

		connMu.Lock()
		remoteAddrs = make(map[string]int)
		connMu.Unlock()

		buf := make([]byte, 32)
		if _, err := r1.ReadAt(buf, 2048); err != nil {
			t.Fatalf("ReadAt refresh on 403 failed: %v", err)
		}
		if got := downURLCalls.Load(); got != 2 {
			t.Fatalf("expected 1 refresh DownloadURL call (total 2), got %d", got)
		}
		connMu.Lock()
		uniqueConns := len(remoteAddrs)
		totalReqs := 0
		for _, c := range remoteAddrs {
			totalReqs += c
		}
		connMu.Unlock()
		if totalReqs != 2 || uniqueConns != 1 {
			t.Fatalf("expected HTTP/1.1 connection reuse after 403 drain (2 requests on 1 conn), got reqs=%d conns=%d", totalReqs, uniqueConns)
		}

		// Simulate r2 having failed on old /stale URL AFTER r1 already refreshed downurl_cache to /fresh:
		// r2 invalidates failedURL=/stale (must NOT delete /fresh!) and downloads with failedURL=/stale -> 0 extra 115 API calls!
		r2.invalidateDownloadURL(ctx, srv.URL+"/stale")
		dl, err := r2.downloadURL(ctx, srv.URL+"/stale")
		if err != nil {
			t.Fatalf("r2 downloadURL reuse failed: %v", err)
		}
		if dl.URL != srv.URL+"/fresh" {
			t.Fatalf("expected r2 to reuse refreshed /fresh URL, got %q", dl.URL)
		}
		if got := downURLCalls.Load(); got != 2 {
			t.Fatalf("expected conditional reuse to avoid extra DownloadURL call (still 2), got %d", got)
		}
	})

	t.Run("negative cache for permanent and consecutive failures", func(t *testing.T) {
		book2 := book
		book2.ID = "b2"
		book2.FileID = "fid2"
		book2.PickCode = "pick_neg_perm"
		coord := newDownURLCoordinator()
		var clockMu sync.Mutex
		curTime := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
		coord.setNowFunc(func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			return curTime
		})

		var permCalls atomic.Int32
		rPerm := NewRemoteReaderAtWithBlockSize(ctx, book2, store, client, cm, logger, 1024)
		rPerm.coord = coord
		rPerm.fetchDownURL = func(_ context.Context, _, _, _ string) (oneonefive.Download, error) {
			permCalls.Add(1)
			return oneonefive.Download{}, errors.New("115 returned 404 file not found")
		}
		if _, err := rPerm.downloadURL(ctx, ""); err == nil {
			t.Fatal("expected error on first permanent failure")
		}
		if _, err := rPerm.downloadURL(ctx, ""); err == nil {
			t.Fatal("expected cached negative error on second call")
		}
		if got := permCalls.Load(); got != 1 {
			t.Fatalf("expected permanent error negative cache to suppress 2nd API call, got calls=%d", got)
		}
		// Advance past 15s negative TTL -> retries again.
		clockMu.Lock()
		curTime = curTime.Add(downURLNegativeCacheTTL + time.Second)
		clockMu.Unlock()
		if _, err := rPerm.downloadURL(ctx, ""); err == nil {
			t.Fatal("expected error after cooldown expiry")
		}
		if got := permCalls.Load(); got != 2 {
			t.Fatalf("expected retry after negative cache expiry (calls=2), got %d", got)
		}

		// Consecutive transient errors trigger negative cache on 2nd failure.
		book3 := book
		book3.ID = "b3"
		book3.FileID = "fid3"
		book3.PickCode = "pick_neg_transient"
		var transCalls atomic.Int32
		rTrans := NewRemoteReaderAtWithBlockSize(ctx, book3, store, client, cm, logger, 1024)
		rTrans.coord = coord
		rTrans.fetchDownURL = func(_ context.Context, _, _, _ string) (oneonefive.Download, error) {
			transCalls.Add(1)
			return oneonefive.Download{}, errors.New("temporary upstream hiccup")
		}
		_, _ = rTrans.downloadURL(ctx, "")
		_, _ = rTrans.downloadURL(ctx, "")
		_, _ = rTrans.downloadURL(ctx, "")
		if got := transCalls.Load(); got != 2 {
			t.Fatalf("expected 2 consecutive transient failures to engage negative cache (calls=2), got %d", got)
		}
	})
}

type failingReaderAt struct {
	err error
}

func (f failingReaderAt) ReadAt([]byte, int64) (int, error) {
	return 0, f.err
}

func (f failingReaderAt) Close() error { return nil }

func TestArchiveTransportAndCancelErrorsPreserved(t *testing.T) {
	prevRec := diagnostics.Default()
	rec, err := diagnostics.New(t.TempDir(), false)
	if err != nil {
		t.Fatal(err)
	}
	diagnostics.SetDefault(rec)
	t.Cleanup(func() { diagnostics.SetDefault(prevRec) })

	cases := []struct {
		name string
		err  error
	}{
		{"canceled", context.Canceled},
		{"deadline", context.DeadlineExceeded},
		{"range_not_supported", ErrRangeNotSupported},
		{"remote_io_502", wrapRemoteIOError(errors.New("webdav range request returned HTTP 502"))},
	}

	t.Run("ZIP loadZIPDirectory preserves transport/cancel errors", func(t *testing.T) {
		for _, tc := range cases {
			_, err := loadZIPDirectory(comicInfoKey{"b", "v"}, failingReaderAt{err: tc.err}, 4096)
			if err == nil {
				t.Fatalf("%s: expected error", tc.name)
			}
			if errors.Is(err, ErrInvalidZIP) {
				t.Fatalf("%s: must NOT wrap transport/cancel error as ErrInvalidZIP, got %v", tc.name, err)
			}
			if !errors.Is(err, tc.err) {
				t.Fatalf("%s: expected errors.Is(%v, %v)", tc.name, err, tc.err)
			}
		}
	})

	t.Run("EPUB loadEPUBDirectory preserves transport/cancel errors", func(t *testing.T) {
		for _, tc := range cases {
			_, err := loadEPUBDirectory(comicInfoKey{"b", "v"}, failingReaderAt{err: tc.err}, 4096)
			if err == nil {
				t.Fatalf("%s: expected error", tc.name)
			}
			if errors.Is(err, ErrInvalidEPUB) {
				t.Fatalf("%s: must NOT wrap transport/cancel error as ErrInvalidEPUB, got %v", tc.name, err)
			}
			if !errors.Is(err, tc.err) {
				t.Fatalf("%s: expected errors.Is(%v, %v)", tc.name, err, tc.err)
			}
		}
	})

	t.Run("RAR & encrypted RAR preserve network errors and support union failover", func(t *testing.T) {
		encRAR := readRARFixture(t, "test_read_format_rar5_encrypted.rar")

		// 1. Mid-stream HTTP 502 during encrypted RAR data read MUST NOT return ErrArchivePasswordInvalid.
		var dropData atomic.Bool
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if dropData.Load() {
				http.Error(w, "bad gateway", http.StatusBadGateway)
				return
			}
			start, end, ok := parseRangeHeader(r.Header.Get("Range"), int64(len(encRAR)))
			if !ok {
				http.Error(w, "range required", http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(encRAR)))
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write(encRAR[start : end+1])
		}))
		defer srv.Close()

		tmp := t.TempDir()
		store, err := database.Open(filepath.Join(tmp, "rar_err.db"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = store.Close() })
		cm, err := cache.New(store, filepath.Join(tmp, "cache"))
		if err != nil {
			t.Fatal(err)
		}
		logger := slog.New(slog.NewTextHandler(io.Discard, nil))
		wdMgr := webdav.NewManager()
		t.Cleanup(wdMgr.Close)
		ctx := context.Background()
		if _, err := store.UpsertWebDAVAccount(ctx, database.WebDAVAccountSecret{
			WebDAVAccount: database.WebDAVAccount{ID: "wd1", Name: "WD1", BaseURL: srv.URL},
		}, false); err != nil {
			t.Fatal(err)
		}
		if err := store.UpsertLibrary(ctx, database.Library{
			ID: "lib_wd", Name: "WD", ProviderType: database.ProviderWebDAV,
			WebDAVAccountID: "wd1", RootCID: "webdav:wd1:/", RootPath: "/", Enabled: true,
		}); err != nil {
			t.Fatal(err)
		}
		nowStr := time.Now().UTC().Format(time.RFC3339Nano)
		if _, err := store.DB().ExecContext(ctx, `
INSERT INTO series(id,library_id,cid,name,relative_path,books_count,created_at,updated_at,seen_scan_id)
VALUES('s_wd','lib_wd','cid_wd','S','S',1,?,?,'scan')`, nowStr, nowStr); err != nil {
			t.Fatal(err)
		}
		if _, err := store.DB().ExecContext(ctx, `
INSERT INTO books(id,series_id,library_id,file_id,parent_cid,name,size,pick_code,number_sort,created_at,updated_at,seen_scan_id)
VALUES('b_wd','s_wd','lib_wd','/enc.cbr','/','enc.cbr',?,'',1,?,?,'scan')`,
			len(encRAR), nowStr, nowStr); err != nil {
			t.Fatal(err)
		}
		book, err := store.BookByID(ctx, "b_wd")
		if err != nil {
			t.Fatal(err)
		}
		rarSvc := NewRARServiceWithWebDAV(store, nil, wdMgr, cm, logger)
		files, _, err := rarSvc.listFilesWithPassword(ctx, book, "password")
		if err != nil {
			t.Fatalf("initial listFilesWithPassword: %v", err)
		}
		entry := PageEntry{
			Number: 1, Name: files[1].Name, Format: formatRAR, ArchiveIndex: 1,
			CompressedSize:   uint64(files[1].PackedSize),
			UncompressedSize: uint64(files[1].UnPackedSize),
			MimeType:         "image/jpeg",
			Encrypted:        true,
			EncScheme:        encSchemeRAR,
		}
		// Clear range cache and force HTTP 502 on next data fetch.
		_ = cm.Clear(ctx, cache.TypeRange)
		dropData.Store(true)
		_, readErr := rarSvc.readEntryWithPassword(ctx, book, entry, 1<<20, "password")
		if readErr == nil {
			t.Fatal("expected transport error on HTTP 502")
		}
		if errors.Is(readErr, ErrArchivePasswordInvalid) || errors.Is(readErr, ErrInvalidRAR) {
			t.Fatalf("HTTP 502 during encrypted RAR read must NOT be misclassified as password/invalid RAR, got %v", readErr)
		}
		if !isTransportOrContextError(readErr) {
			t.Fatalf("expected transport error classification, got %v", readErr)
		}
		if !shouldFallbackReplica(readErr) {
			t.Fatalf("expected shouldFallbackReplica(readErr)=true for union failover, err=%v", readErr)
		}

		// 2. Canceled context on ListPages / ReadPage must NOT record diagnostics.LevelError.
		canceledCtx, cancel := context.WithCancel(ctx)
		cancel()
		zipSvc := NewZIPServiceWithWebDAV(store, nil, wdMgr, cm, logger)
		zipSvc.open = func(ctx context.Context, _ database.Book) (ReaderAtCloser, int64, error) {
			return failingReaderAt{err: ctx.Err()}, 4096, nil
		}
		_, zErr := zipSvc.ListPages(canceledCtx, book)
		if !errors.Is(zErr, context.Canceled) {
			t.Fatalf("expected context.Canceled from ZIP ListPages, got %v", zErr)
		}
		_, rErr := rarSvc.ListPages(canceledCtx, book)
		if !errors.Is(rErr, context.Canceled) {
			t.Fatalf("expected context.Canceled from RAR ListPages, got %v", rErr)
		}
		for _, ev := range rec.Recent(200) {
			if ev.Level == diagnostics.LevelError && ev.CorrelationID == book.ID {
				t.Fatalf("context.Canceled must NOT emit diagnostics.LevelError: %+v", ev)
			}
		}
	})

	t.Run("Union encrypted RAR failover when upper layer suffers network 502", func(t *testing.T) {
		encRAR := readRARFixture(t, "test_read_format_rar5_encrypted.rar")
		var upperDown atomic.Bool
		upperSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if upperDown.Load() {
				http.Error(w, "upstream 502", http.StatusBadGateway)
				return
			}
			start, end, ok := parseRangeHeader(r.Header.Get("Range"), int64(len(encRAR)))
			if !ok {
				http.Error(w, "range required", http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(encRAR)))
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write(encRAR[start : end+1])
		}))
		defer upperSrv.Close()

		tmp := t.TempDir()
		lowerRoot := filepath.Join(tmp, "lower")
		if err := os.MkdirAll(filepath.Join(lowerRoot, "S"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(lowerRoot, "S", "enc.cbr"), encRAR, 0o600); err != nil {
			t.Fatal(err)
		}

		store, err := database.Open(filepath.Join(tmp, "union_enc_rar.db"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = store.Close() })
		cm, err := cache.New(store, filepath.Join(tmp, "cache"))
		if err != nil {
			t.Fatal(err)
		}
		logger := slog.New(slog.NewTextHandler(io.Discard, nil))
		wdMgr := webdav.NewManager()
		t.Cleanup(wdMgr.Close)
		svc := NewServiceWithWebDAV(store, nil, wdMgr, cm, logger)
		t.Cleanup(svc.Close)

		ctx := context.Background()
		if _, err := store.UpsertWebDAVAccount(ctx, database.WebDAVAccountSecret{
			WebDAVAccount: database.WebDAVAccount{ID: "wd_upper", Name: "WDUpper", BaseURL: upperSrv.URL},
		}, false); err != nil {
			t.Fatal(err)
		}
		if err := store.UpsertLibrary(ctx, database.Library{
			ID: "lib_upper", Name: "Upper", ProviderType: database.ProviderWebDAV,
			WebDAVAccountID: "wd_upper", RootCID: "webdav:wd_upper:/", RootPath: "/", Enabled: true,
		}); err != nil {
			t.Fatal(err)
		}
		if err := store.UpsertLibrary(ctx, database.Library{
			ID: "lib_lower", Name: "Lower", ProviderType: database.ProviderLocal,
			RootCID: "local:" + lowerRoot, RootPath: lowerRoot, Enabled: true,
		}); err != nil {
			t.Fatal(err)
		}
		nowStr := time.Now().UTC().Format(time.RFC3339Nano)
		if _, err := store.DB().ExecContext(ctx, `
INSERT INTO series(id,library_id,cid,name,relative_path,books_count,created_at,updated_at,seen_scan_id) VALUES
  ('s_up','lib_upper','c_up','S','S',1,?,?,'scan'),
  ('s_lo','lib_lower','c_lo','S','S',1,?,?,'scan')`,
			nowStr, nowStr, nowStr, nowStr); err != nil {
			t.Fatal(err)
		}
		if _, err := store.DB().ExecContext(ctx, `
INSERT INTO books(id,series_id,library_id,file_id,parent_cid,name,size,pick_code,number_sort,created_at,updated_at,seen_scan_id) VALUES
  ('b_up','s_up','lib_upper','/S/enc.cbr','/S','enc.cbr',?,'',1,?,?,'scan'),
  ('b_lo','s_lo','lib_lower','S/enc.cbr','S','enc.cbr',?,'',1,?,?,'scan')`,
			len(encRAR), nowStr, nowStr, len(encRAR), nowStr, nowStr); err != nil {
			t.Fatal(err)
		}
		unionLib, _, err := store.CreateUnionLibrary(ctx, "UnionEncRAR", true, []string{"lib_upper", "lib_lower"})
		if err != nil {
			t.Fatal(err)
		}
		uSeries, _, err := store.SeriesPage(ctx, database.SeriesQuery{LibraryIDs: []string{unionLib.ID}, Size: 10})
		if err != nil || len(uSeries) != 1 {
			t.Fatalf("union series: len=%d err=%v", len(uSeries), err)
		}
		uBooks, _, err := store.BooksPage(ctx, database.BookQuery{SeriesID: uSeries[0].ID, Unpaged: true})
		if err != nil || len(uBooks) != 1 {
			t.Fatalf("union books: len=%d err=%v", len(uBooks), err)
		}
		uBook := uBooks[0]

		// Pre-populate archive index for the encrypted entry ("b.txt" as page 1) on both physical replicas
		// because test_read_format_rar5_encrypted.rar contains .txt files rather than .jpg pages.
		bUp, err := store.BookByIDAny(ctx, "b_up")
		if err != nil {
			t.Fatal(err)
		}
		bLo, err := store.BookByIDAny(ctx, "b_lo")
		if err != nil {
			t.Fatal(err)
		}
		files, _, err := svc.rar.listFilesWithPassword(ctx, bLo, "password")
		if err != nil {
			t.Fatal(err)
		}
		entry := PageEntry{
			Number: 1, Name: files[1].Name, Format: formatRAR, ArchiveIndex: 1,
			CompressedSize:   uint64(files[1].PackedSize),
			UncompressedSize: uint64(files[1].UnPackedSize),
			MimeType:         "image/jpeg",
			Encrypted:        true,
			EncScheme:        encSchemeRAR,
		}
		idxRaw, _ := json.Marshal([]PageEntry{entry})
		for _, pb := range []database.Book{bUp, bLo} {
			if err := store.RecordArchiveIndexBuild(ctx, pb.ID, BookVersion(pb), string(idxRaw), 1, time.Millisecond); err != nil {
				t.Fatal(err)
			}
		}
		// Bind the valid password to the union book and physical replicas.
		if err := store.SaveArchivePasswordBinding(ctx, uBook, "password", bUp, bLo); err != nil {
			t.Fatal(err)
		}

		// Upper layer goes down with HTTP 502: ReadPage MUST transparently fail over to Lower and decrypt!
		upperDown.Store(true)
		page, err := svc.ReadPage(ctx, uBook, 1)
		if err != nil {
			t.Fatalf("expected union encrypted RAR failover to lower layer on HTTP 502, got err=%v", err)
		}
		if string(page.Data) != "This is from b.txt" {
			t.Fatalf("unexpected decrypted bytes from lower replica: %q", string(page.Data))
		}
	})
}

func TestRARDirectoryLRUCacheAvoidsRescanAndEvicts(t *testing.T) {
	data := readRARFixture(t, "test_read_format_rar.rar")
	service, book, _ := newRemoteRARTest(t, data)
	ctx := context.Background()

	files, _, err := service.listFilesWithPassword(ctx, book, "")
	if err != nil {
		t.Fatal(err)
	}
	if len(files) < 2 {
		t.Fatalf("expected >= 2 files in fixture, got %d", len(files))
	}
	entry0 := PageEntry{
		Number: 1, Name: files[0].Name, Format: formatRAR, ArchiveIndex: 0,
		CompressedSize: uint64(files[0].PackedSize), UncompressedSize: uint64(files[0].UnPackedSize),
	}
	entry1 := PageEntry{
		Number: 2, Name: files[1].Name, Format: formatRAR, ArchiveIndex: 1,
		CompressedSize: uint64(files[1].PackedSize), UncompressedSize: uint64(files[1].UnPackedSize),
	}

	// First readEntryWithPassword populates the directory cache.
	if _, err := service.readEntryWithPassword(ctx, book, entry0, 1<<20, ""); err != nil {
		t.Fatalf("read entry 0: %v", err)
	}
	key := makeRARDirectoryKey(book, "")
	dir1, ok := service.findDirectory(key)
	if !ok {
		t.Fatal("expected RAR directory to be cached after first readEntryWithPassword")
	}

	// Second readEntryWithPassword for a different entry reuses the SAME cached rarDirectory (same remoteFS pointer).
	if _, err := service.readEntryWithPassword(ctx, book, entry1, 1<<20, ""); err != nil {
		t.Fatalf("read entry 1: %v", err)
	}
	dir2, ok := service.findDirectory(key)
	if !ok || dir2.remoteFS != dir1.remoteFS {
		t.Fatal("expected second readEntryWithPassword to reuse cached RAR directory without rescan")
	}

	// Verify LRU cap = 8 and recency promotion.
	for i := 0; i < 10; i++ {
		b := book
		b.ID = fmt.Sprintf("book-%d", i)
		service.rememberDirectory(rarDirectory{key: makeRARDirectoryKey(b, "")})
		if i == 5 {
			// Touch book-0 so it moves to MRU and survives eviction of book-1/book-2.
			b0 := book
			b0.ID = "book-0"
			if _, found := service.findDirectory(makeRARDirectoryKey(b0, "")); !found {
				t.Fatal("book-0 should still be in LRU at i=5")
			}
		}
	}
	service.directoriesMu.Lock()
	cacheLen := len(service.directories)
	service.directoriesMu.Unlock()
	if cacheLen != 8 {
		t.Fatalf("expected LRU cache size 8, got %d", cacheLen)
	}
	b0 := book
	b0.ID = "book-0"
	if _, found := service.findDirectory(makeRARDirectoryKey(b0, "")); !found {
		t.Fatal("expected recently touched book-0 to survive LRU eviction")
	}
	b1 := book
	b1.ID = "book-1"
	if _, found := service.findDirectory(makeRARDirectoryKey(b1, "")); found {
		t.Fatal("expected least-recently-used book-1 to be evicted")
	}
}

type blockingHeaderReaderAt struct {
	base      *bytes.Reader
	blockOff  int64
	started   chan struct{}
	release   chan struct{}
	blockOnce sync.Once
}

func (b *blockingHeaderReaderAt) ReadAt(p []byte, off int64) (int, error) {
	if off == b.blockOff {
		b.blockOnce.Do(func() {
			close(b.started)
			<-b.release
		})
	}
	return b.base.ReadAt(p, off)
}

func TestComicInfoZIPReaderDataOffsetLockFree(t *testing.T) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, name := range []string{"01.jpg", "02.jpg", "03.jpg"} {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte("payload-" + name)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	raw := buf.Bytes()
	dir, err := loadZIPDirectory(comicInfoKey{"b", "v"}, bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		t.Fatal(err)
	}
	if len(dir.source.localOffsets) != 3 {
		t.Fatalf("expected 3 pre-parsed localOffsets, got %d", len(dir.source.localOffsets))
	}

	f1, f2, f3 := dir.reader.File[0], dir.reader.File[1], dir.reader.File[2]
	// Warm f1 into r.offsets cache.
	off1, err := dir.source.dataOffset(f1, bytes.NewReader(raw))
	if err != nil || off1 <= 0 {
		t.Fatalf("warm f1 dataOffset: off=%d err=%v", off1, err)
	}

	blocker := &blockingHeaderReaderAt{
		base:     bytes.NewReader(raw),
		blockOff: dir.source.localOffsets[f2],
		started:  make(chan struct{}),
		release:  make(chan struct{}),
	}

	f2Done := make(chan int64, 1)
	go func() {
		off, err := dir.source.dataOffset(f2, blocker)
		if err != nil {
			t.Errorf("f2 dataOffset: %v", err)
		}
		f2Done <- off
	}()

	select {
	case <-blocker.started:
	case <-time.After(2 * time.Second):
		t.Fatal("f2 did not enter blocked ReadAt")
	}

	// While f2 is blocked on a slow 30-byte local header ReadAt:
	// 1) Cached f1 completes immediately without blocking.
	f1Done := make(chan int64, 1)
	go func() {
		off, _ := dir.source.dataOffset(f1, blocker)
		f1Done <- off
	}()
	select {
	case got := <-f1Done:
		if got != off1 {
			t.Fatalf("cached f1 offset=%d, want %d", got, off1)
		}
	case <-time.After(300 * time.Millisecond):
		t.Fatal("cached f1 dataOffset was blocked by slow f2 local header read!")
	}

	// 2) Uncached f3 ALSO reads its 30-byte local header lock-free without waiting on f2!
	f3Done := make(chan int64, 1)
	go func() {
		off, _ := dir.source.dataOffset(f3, bytes.NewReader(raw))
		f3Done <- off
	}()
	select {
	case got := <-f3Done:
		if got <= 0 {
			t.Fatalf("uncached f3 offset=%d, want > 0", got)
		}
	case <-time.After(300 * time.Millisecond):
		t.Fatal("uncached f3 dataOffset was blocked by slow f2 local header read!")
	}

	close(blocker.release)
	select {
	case got := <-f2Done:
		if got <= 0 {
			t.Fatalf("f2 offset=%d, want > 0", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("f2 dataOffset did not complete after release")
	}
}

func TestEPUBMaxPageSizeSettingAndCalibratedSizeVersion(t *testing.T) {
	store, svc, rootDir := newTestEPUBEnv(t)
	ctx := context.Background()

	// Build a minimal valid fixed-layout 1-page EPUB.
	img := makeTestJPEG(t, 32, 32, color.RGBA{R: 120, G: 180, B: 60, A: 255})
	opf := `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>EPUB Size Test</dc:title>
    <meta property="rendition:layout">pre-paginated</meta>
  </metadata>
  <manifest>
    <item id="p1" href="p1.xhtml" media-type="application/xhtml+xml"/>
    <item id="img1" href="img1.jpg" media-type="image/jpeg"/>
  </manifest>
  <spine><itemref idref="p1"/></spine>
</package>`
	p1XHTML := `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body><img src="img1.jpg"/></body></html>`
	epubRaw := buildEPUBBytes(t, []epubZipEntry{
		{name: "mimetype", data: []byte("application/epub+zip")},
		{name: "META-INF/container.xml", data: []byte(stdContainerXML)},
		{name: "OEBPS/content.opf", data: []byte(opf)},
		{name: "OEBPS/p1.xhtml", data: []byte(p1XHTML)},
		{name: "OEBPS/img1.jpg", data: img},
	})

	t.Run("EPUB reads max_page_size setting with safe default fallback", func(t *testing.T) {
		book := insertTestEPUBBook(t, store, rootDir, "b-epub-max", "s-epub-max", "max.epub", epubRaw)
		pages, err := svc.epub.listPages(ctx, book)
		if err != nil || len(pages) != 1 {
			t.Fatalf("listPages: len=%d err=%v", len(pages), err)
		}
		// Set max_page_size smaller than image -> ErrPageTooLarge.
		if err := store.SetSetting(ctx, "max_page_size", "32"); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.epub.readIndexedPage(ctx, book, pages[0], 1, 1); !errors.Is(err, ErrPageTooLarge) {
			t.Fatalf("expected ErrPageTooLarge when max_page_size=32, got %v", err)
		}
		// Set max_page_size <= 0 -> falls back to default 100 MiB and succeeds.
		if err := store.SetSetting(ctx, "max_page_size", "0"); err != nil {
			t.Fatal(err)
		}
		pd, err := svc.epub.readIndexedPage(ctx, book, pages[0], 1, 1)
		if err != nil || !bytes.Equal(pd.Data, img) {
			t.Fatalf("expected fallback to 100MiB default when max_page_size=0, err=%v len=%d", err, len(pd.Data))
		}
	})

	t.Run("ZIP RAR EPUB calibrate actualSize before computing BookVersion", func(t *testing.T) {
		// 1. EPUB with stale DB size (0)
		epubBook := insertTestEPUBBook(t, store, rootDir, "b-epub-cal", "s-epub-cal", "cal.epub", epubRaw)
		if _, err := store.DB().ExecContext(ctx, `UPDATE books SET size=0 WHERE id=?`, epubBook.ID); err != nil {
			t.Fatal(err)
		}
		epubBook, _ = store.BookByID(ctx, epubBook.ID)
		if _, err := svc.epub.listPages(ctx, epubBook); err != nil {
			t.Fatalf("epub listPages with stale size: %v", err)
		}
		calEPUB := epubBook
		calEPUB.Size = int64(len(epubRaw))
		if _, ok, err := store.ArchiveIndexRawForVersion(ctx, epubBook.ID, BookVersion(calEPUB)); err != nil || !ok {
			t.Fatalf("expected EPUB archive index stored under calibrated size version %q, ok=%v err=%v", BookVersion(calEPUB), ok, err)
		}

		// 2. ZIP with stale DB size (0)
		var zBuf bytes.Buffer
		zw := zip.NewWriter(&zBuf)
		w, _ := zw.Create("01.jpg")
		_, _ = w.Write(img)
		_ = zw.Close()
		zipRaw := zBuf.Bytes()
		zipBook := insertTestEPUBBook(t, store, rootDir, "b-zip-cal", "s-zip-cal", "cal.cbz", zipRaw)
		if _, err := store.DB().ExecContext(ctx, `UPDATE books SET size=0 WHERE id=?`, zipBook.ID); err != nil {
			t.Fatal(err)
		}
		zipBook, _ = store.BookByID(ctx, zipBook.ID)
		if _, err := svc.zip.ListPages(ctx, zipBook); err != nil {
			t.Fatalf("zip ListPages with stale size: %v", err)
		}
		calZIP := zipBook
		calZIP.Size = int64(len(zipRaw))
		if _, ok, err := store.ArchiveIndexRawForVersion(ctx, zipBook.ID, BookVersion(calZIP)); err != nil || !ok {
			t.Fatalf("expected ZIP archive index stored under calibrated size version %q, ok=%v err=%v", BookVersion(calZIP), ok, err)
		}

		// 3. RAR with stale DB size (0)
		rarRaw := readRARFixture(t, "test_read_format_rar.rar")
		rarBook := insertTestEPUBBook(t, store, rootDir, "b-rar-cal", "s-rar-cal", "cal.cbr", rarRaw)
		if _, err := store.DB().ExecContext(ctx, `UPDATE books SET size=0 WHERE id=?`, rarBook.ID); err != nil {
			t.Fatal(err)
		}
		rarBook, _ = store.BookByID(ctx, rarBook.ID)
		if _, err := svc.rar.ListPages(ctx, rarBook); err != nil {
			t.Fatalf("rar ListPages with stale size: %v", err)
		}
		calRAR := rarBook
		calRAR.Size = int64(len(rarRaw))
		if _, ok, err := store.ArchiveIndexRawForVersion(ctx, rarBook.ID, BookVersion(calRAR)); err != nil || !ok {
			t.Fatalf("expected RAR archive index stored under calibrated size version %q, ok=%v err=%v", BookVersion(calRAR), ok, err)
		}
	})
}

func TestVolumeIndexPrefetchFailureCooldown(t *testing.T) {
	store, current := volumePrefetchTestStore(t)
	if err := store.SetSetting(context.Background(), "volume_index_prefetch_enabled", "true"); err != nil {
		t.Fatal(err)
	}

	var (
		clockMu sync.Mutex
		curTime = time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
		errMu   sync.Mutex
		nextErr = ErrSolidRAR
		calls   atomic.Int64
	)
	attempted := make(chan string, 10)
	prefetcher := newVolumeIndexPrefetcher(
		store,
		func(_ context.Context, book database.Book) ([]PageEntry, error) {
			calls.Add(1)
			attempted <- book.ID
			errMu.Lock()
			err := nextErr
			errMu.Unlock()
			if err != nil {
				return nil, err
			}
			return []PageEntry{{Number: 1}}, nil
		},
		testLogger(),
	)
	defer prefetcher.Close()
	prefetcher.setNowFunc(func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return curTime
	})

	// 1. Permanent failure (ErrSolidRAR) engages 15m cooldown.
	prefetcher.Trigger(current, 10, 20)
	select {
	case <-attempted:
	case <-time.After(2 * time.Second):
		t.Fatal("first prefetch attempt did not run")
	}
	// Wait briefly for worker to finish and clear pending.
	time.Sleep(50 * time.Millisecond)

	// Repeated triggers on pages 11, 12, 13 MUST be suppressed during cooldown.
	for _, p := range []int{11, 12, 13} {
		prefetcher.Trigger(current, p, 20)
		time.Sleep(30 * time.Millisecond)
	}
	assertNoVolumePrefetch(t, attempted)
	if got := calls.Load(); got != 1 {
		t.Fatalf("expected permanent failure cooldown to suppress retries, calls=%d want 1", got)
	}

	// 2. Advance clock past 15m -> next failure is context.Canceled (must NOT trigger cooldown).
	clockMu.Lock()
	curTime = curTime.Add(volumePrefetchPermanentCooldown + time.Second)
	clockMu.Unlock()
	errMu.Lock()
	nextErr = context.Canceled
	errMu.Unlock()

	prefetcher.Trigger(current, 14, 20)
	select {
	case <-attempted:
	case <-time.After(2 * time.Second):
		t.Fatal("retry after permanent cooldown expiry did not run")
	}
	time.Sleep(50 * time.Millisecond)

	// Because previous error was context.Canceled, NO cooldown was set -> transient error runs immediately!
	errMu.Lock()
	nextErr = errors.New("transient network timeout")
	errMu.Unlock()
	prefetcher.Trigger(current, 15, 20)
	select {
	case <-attempted:
	case <-time.After(2 * time.Second):
		t.Fatal("context.Canceled should not have set a cooldown")
	}
	time.Sleep(50 * time.Millisecond)

	// Transient error engages 60s cooldown -> suppressed at +30s, retried at +61s and succeeds.
	clockMu.Lock()
	curTime = curTime.Add(30 * time.Second)
	clockMu.Unlock()
	prefetcher.Trigger(current, 16, 20)
	assertNoVolumePrefetch(t, attempted)

	clockMu.Lock()
	curTime = curTime.Add(volumePrefetchTransientCooldown)
	clockMu.Unlock()
	errMu.Lock()
	nextErr = nil
	errMu.Unlock()
	prefetcher.Trigger(current, 17, 20)
	select {
	case <-attempted:
	case <-time.After(2 * time.Second):
		t.Fatal("retry after transient cooldown expiry did not run")
	}
	if got := calls.Load(); got != 4 {
		t.Fatalf("unexpected total buildIndex calls=%d, want 4", got)
	}
}

func TestIsTransportOrContextErrorRecognizesWebDAVAndRemoteIO(t *testing.T) {
	if !isTransportOrContextError(wrapRemoteIOError(errors.New("boom"))) {
		t.Fatal("expected remoteIOError to be recognized")
	}
	if !isTransportOrContextError(fmt.Errorf("wrapped: %w", context.Canceled)) {
		t.Fatal("expected wrapped context.Canceled to be recognized")
	}
	if !isTransportOrContextError(fmt.Errorf("wrapped: %w", ErrRangeNotSupported)) {
		t.Fatal("expected wrapped ErrRangeNotSupported to be recognized")
	}
	if !isTransportOrContextError(webdav.ErrRangeNotSupported) || !isTransportOrContextError(webdav.ErrAuthFailed) || !isTransportOrContextError(webdav.ErrNotFound) {
		t.Fatal("expected webdav sentinel errors to be recognized")
	}
	if isTransportOrContextError(ErrInvalidRAR) || isTransportOrContextError(ErrArchivePasswordInvalid) {
		t.Fatal("archive format/password errors must NOT be classified as transport errors")
	}
	if !strings.Contains(wrapRemoteIOError(errors.New("http 502")).Error(), "http 502") {
		t.Fatal("wrapRemoteIOError must preserve underlying error message")
	}
}
