package thumbnail

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/xJogger/fake-komga-115/internal/database"
)

func TestBatchManagerLatestLimitAndSkip(t *testing.T) {
	store, libraryID := batchTestStore(t)
	insertBatchSeries(t, store, libraryID, "old", "Old", "2024-01-01T00:00:00Z")
	insertBatchSeries(t, store, libraryID, "middle", "Middle", "2025-01-01T00:00:00Z")
	insertBatchSeries(t, store, libraryID, "new", "New", "2026-01-01T00:00:00Z")

	var mu sync.Mutex
	var selected []string
	manager := newBatchManager(store, func(_ context.Context, seriesID string) (bool, error) {
		mu.Lock()
		selected = append(selected, seriesID)
		mu.Unlock()
		return seriesID == "new", nil
	}, batchTestLogger())
	defer manager.Close()

	started, err := manager.Start(context.Background(), libraryID, false, 2)
	if err != nil {
		t.Fatal(err)
	}
	run := waitBatchRun(t, manager, started.ID)
	if run.Status != "success" || run.TotalSeries != 2 || run.ProcessedSeries != 2 {
		t.Fatalf("unexpected run: %#v", run)
	}
	if run.GeneratedCount != 1 || run.SkippedCount != 1 || run.FailedCount != 0 {
		t.Fatalf("unexpected counts: %#v", run)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(selected) != 2 || selected[0] != "new" || selected[1] != "middle" {
		t.Fatalf("latest series selection/order = %#v", selected)
	}
}

func TestBatchManagerContinuesAfterFailure(t *testing.T) {
	store, libraryID := batchTestStore(t)
	insertBatchSeries(t, store, libraryID, "one", "One", "2024-01-01T00:00:00Z")
	insertBatchSeries(t, store, libraryID, "two", "Two", "2025-01-01T00:00:00Z")
	insertBatchSeries(t, store, libraryID, "three", "Three", "2026-01-01T00:00:00Z")

	manager := newBatchManager(store, func(_ context.Context, seriesID string) (bool, error) {
		if seriesID == "two" {
			return false, errors.New("cannot read https://secret.example/page")
		}
		return true, nil
	}, batchTestLogger())
	defer manager.Close()

	started, err := manager.Start(context.Background(), libraryID, true, 0)
	if err != nil {
		t.Fatal(err)
	}
	run := waitBatchRun(t, manager, started.ID)
	if run.Status != "partial" || run.ProcessedSeries != 3 ||
		run.GeneratedCount != 2 || run.FailedCount != 1 {
		t.Fatalf("unexpected partial run: %#v", run)
	}
	if len(run.Errors) != 1 || run.Errors[0] != "Two: cannot read [redacted-url]" {
		t.Fatalf("unexpected safe errors: %#v", run.Errors)
	}
}

func TestBatchManagerCancel(t *testing.T) {
	store, libraryID := batchTestStore(t)
	insertBatchSeries(t, store, libraryID, "one", "One", "2026-01-01T00:00:00Z")

	entered := make(chan struct{})
	manager := newBatchManager(store, func(ctx context.Context, _ string) (bool, error) {
		close(entered)
		<-ctx.Done()
		return false, ctx.Err()
	}, batchTestLogger())
	defer manager.Close()

	started, err := manager.Start(context.Background(), libraryID, true, 0)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("thumbnail job did not begin")
	}
	if err := manager.Cancel(context.Background(), started.ID); err != nil {
		t.Fatal(err)
	}
	run := waitBatchRun(t, manager, started.ID)
	if run.Status != "canceled" || run.ProcessedSeries != 0 || run.FailedCount != 0 {
		t.Fatalf("unexpected canceled run: %#v", run)
	}
}

func batchTestStore(t *testing.T) (*database.Store, string) {
	t.Helper()
	store, err := database.Open(t.TempDir() + "/test.db")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	libraryID := "library"
	if err := store.UpsertLibrary(context.Background(), database.Library{
		ID: libraryID, Name: "Library", RootCID: "root", Enabled: true,
	}); err != nil {
		t.Fatal(err)
	}
	return store, libraryID
}

func insertBatchSeries(
	t *testing.T,
	store *database.Store,
	libraryID string,
	seriesID string,
	name string,
	modified string,
) {
	t.Helper()
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if _, err := store.DB().Exec(`
INSERT INTO series(
 id,library_id,cid,name,relative_path,created_at,updated_at,seen_scan_id
) VALUES(?,?,?,?,?,?,?,'scan')`,
		seriesID, libraryID, "cid-"+seriesID, name, name, now, now); err != nil {
		t.Fatal(err)
	}
	if _, err := store.DB().Exec(`
INSERT INTO books(
 id,series_id,library_id,file_id,parent_cid,name,size,pick_code,sha1,
 file_created_at,file_modified_at,number_sort,created_at,updated_at,seen_scan_id
) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,'scan')`,
		"book-"+seriesID, seriesID, libraryID, "file-"+seriesID, "cid-"+seriesID,
		"001.cbz", 100, "pick-"+seriesID, "", modified, modified, 1, now, now); err != nil {
		t.Fatal(err)
	}
}

func waitBatchRun(t *testing.T, manager *BatchManager, runID string) BatchRun {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		run, err := manager.Run(context.Background(), runID)
		if err != nil {
			t.Fatal(err)
		}
		switch run.Status {
		case "success", "partial", "failed", "canceled":
			return run
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("thumbnail job did not finish")
	return BatchRun{}
}

func batchTestLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func TestMissingUnboundBatchLimitsEligibleSeries(t *testing.T) {
	store, lib := batchTestStore(t)
	insertBatchSeries(t, store, lib, "bound", "Manually bound", "2025-04-01T00:00:00Z")
	insertBatchSeries(t, store, lib, "external", "External cover", "2025-04-02T00:00:00Z")
	insertBatchSeries(t, store, lib, "valid", "Has cover", "2025-03-01T00:00:00Z")
	insertBatchSeries(t, store, lib, "newer", "Missing cover", "2025-02-01T00:00:00Z")
	insertBatchSeries(t, store, lib, "older", "Missing cover", "2025-01-01T00:00:00Z")
	if _, err := store.DB().Exec(`INSERT INTO series_metadata(series_id,bgm_subject_id,scrape_status,updated_at) VALUES ('bound',10,'manual','')`); err != nil {
		t.Fatal(err)
	}
	if _, err := store.DB().Exec(`
INSERT INTO series_metadata(series_id,ext_source_id,ext_entry_id,ext_cover_url,updated_at)
VALUES ('external','catalog','101','https://covers.example.test/101.png',''),
       ('newer','catalog','102','','')`); err != nil {
		t.Fatal(err)
	}
	if _, err := store.DB().Exec(`
INSERT INTO series_thumbnails(series_id,source_book_id,source_version,path,media_type,width,height,size,created_at,updated_at)
VALUES('valid','book-valid','1','fixture','image/jpeg',1,1,1,'','')`); err != nil {
		t.Fatal(err)
	}
	called := make(chan string, 8)
	manager := newBatchManager(store, func(_ context.Context, id string) (bool, error) {
		called <- id
		return true, nil
	}, batchTestLogger())
	defer manager.Close()
	manager.hasValid = func(_ context.Context, id string) (bool, error) { return id == "valid", nil }
	run, err := manager.StartMissingUnbound(context.Background(), lib, false, 1)
	if err != nil {
		t.Fatal(err)
	}
	finished := waitBatchRun(t, manager, run.ID)
	if finished.TotalSeries != 1 || finished.GeneratedCount != 1 || len(called) != 1 || <-called != "newer" {
		t.Fatalf("wrong eligible selection: %+v", finished)
	}
	// A cover can be bound after selection and before the worker reaches the series.
	if _, err := store.DB().Exec(`UPDATE series_metadata SET ext_cover_url='https://covers.example.test/102.png' WHERE series_id='newer'`); err != nil {
		t.Fatal(err)
	}
	if generated, err := manager.runSeries(t.Context(), "newer", true); err != nil || generated || len(called) != 0 {
		t.Fatalf("bound external cover generated = %v, err = %v, calls = %d", generated, err, len(called))
	}
}

func TestBatchProgressDatabaseErrorFailsRunAndReportsLibrarySource(t *testing.T) {
	ctx := t.Context()
	store, libraryID := batchTestStore(t)
	account, err := store.UpsertWebDAVAccount(ctx, database.WebDAVAccountSecret{
		WebDAVAccount: database.WebDAVAccount{Name: "Fixture DAV", BaseURL: "https://example.invalid"},
	}, false)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.UpsertLibrary(ctx, database.Library{
		ID: libraryID, Name: "Fixture library", ProviderType: database.ProviderWebDAV,
		RootCID: "root", RootPath: "/comics", WebDAVAccountID: account.ID, Enabled: true,
	}); err != nil {
		t.Fatal(err)
	}
	insertBatchSeries(t, store, libraryID, "book-series", "Series", "2024-01-01T00:00:00Z")
	if _, err := store.DB().ExecContext(ctx, `
CREATE TRIGGER fixture_fail_progress BEFORE UPDATE OF processed_series ON thumbnail_runs
WHEN NEW.completed_at IS NULL
BEGIN SELECT RAISE(ABORT,'fixture progress write failed'); END`); err != nil {
		t.Fatal(err)
	}
	manager := newBatchManager(store, func(context.Context, string) (bool, error) { return true, nil }, batchTestLogger())
	defer manager.Close()

	started, err := manager.Start(ctx, libraryID, true, 0)
	if err != nil {
		t.Fatal(err)
	}
	run := waitBatchRun(t, manager, started.ID)
	if run.Status != "failed" || len(run.Errors) != 1 || !strings.Contains(run.Errors[0], "fixture progress write failed") {
		t.Fatalf("progress DB error produced %+v", run)
	}
	all, err := manager.Runs(ctx, 10)
	if err != nil || len(all) != 1 {
		t.Fatalf("thumbnail jobs = %+v, %v", all, err)
	}
	for _, result := range []BatchRun{started, run, all[0]} {
		if result.ProviderType != database.ProviderWebDAV || result.WebDAVAccountName != account.Name {
			t.Fatalf("thumbnail job source = %+v", result)
		}
	}
}
