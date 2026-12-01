package kobo

import (
	"archive/zip"
	"bytes"
	"database/sql"
	"errors"
	"image"
	"image/png"
	"log/slog"
	"os"
	"path/filepath"
	"testing"

	"github.com/xJogger/fake-komga-115/internal/archive"
	readercache "github.com/xJogger/fake-komga-115/internal/cache"
	"github.com/xJogger/fake-komga-115/internal/database"
)

func TestKoboServiceSyncRemovalsAndExplicitConversion(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	store, err := database.Open(filepath.Join(dir, "catalog.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	user, err := store.CreateUser(ctx, database.CreateUserInput{Username: "fixture-owner", Password: t.Name() + "-fixture", AllLibraries: true})
	if err != nil {
		t.Fatal(err)
	}
	ctx = database.WithUserScope(ctx, user.Scope())
	if err := store.UpsertLibrary(ctx, database.Library{ID: "library", Name: "Fixture", ProviderType: database.ProviderLocal, RootPath: dir, Enabled: true}); err != nil {
		t.Fatal(err)
	}
	var raw bytes.Buffer
	input := zip.NewWriter(&raw)
	page, err := input.Create("1.png")
	if err != nil {
		t.Fatal(err)
	}
	if err := png.Encode(page, image.NewGray(image.Rect(0, 0, 60, 90))); err != nil {
		t.Fatal(err)
	}
	if err := input.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := store.DB().Exec(`
INSERT INTO series(id,library_id,cid,name,relative_path,created_at,updated_at,seen_scan_id)
VALUES('series','library','series','Fixture','','','','scan');
INSERT INTO books(id,series_id,library_id,file_id,parent_cid,name,size,pick_code,number_sort,created_at,updated_at,seen_scan_id)
VALUES('book','series','library','book.cbz','','book.cbz',?,'',1,'','','scan');`, raw.Len()); err != nil {
		t.Fatal(err)
	}
	pages, err := readercache.New(store, filepath.Join(dir, "cache"))
	if err != nil {
		t.Fatal(err)
	}
	archives := archive.NewService(store, nil, pages, slog.Default())
	defer archives.Close()
	service, err := NewService(ctx, dir, store, archives)
	if err != nil {
		t.Fatal(err)
	}
	defer service.Close()
	if service.Cache.dir != filepath.Join(dir, "kobo-cache") || service.UploadsDir != filepath.Join(dir, "kobo-uploads") ||
		service.Queue.Status().QPS != DefaultConversionQPS {
		t.Fatal("invalid Kobo service defaults")
	}
	device, err := store.CreateKoboDevice(ctx, "Fixture device", "fixture-digest", "")
	if err != nil {
		t.Fatal(err)
	}
	device.UnreadOnly = true
	if _, err := store.UpdateKoboDevice(ctx, device); err != nil {
		t.Fatal(err)
	}
	collection, err := store.CreateCollection(ctx, "Fixture collection", false, []string{"series"})
	if err != nil {
		t.Fatal(err)
	}
	if err := service.EnqueueSyncedBooks(ctx, device.ID); err != nil {
		t.Fatal(err)
	}
	if status := service.Queue.Status(); status.ActiveJob != nil || len(status.QueuedJobs) != 0 {
		t.Fatalf("unselected book queued: %+v", status)
	}
	upload, err := store.CreateKoboUpload(ctx, database.KoboUpload{Filename: "text.epub", Title: "Fixture", FilePath: "text.epub"})
	if err != nil {
		t.Fatal(err)
	}
	on := true
	if _, err := store.UpdateCollection(ctx, collection.ID, nil, nil, nil, &on); err != nil {
		t.Fatal(err)
	}
	// The selected archive does not exist yet. Sync planning is metadata-only.
	plan, err := service.PlanSync(ctx, device.ID)
	if err != nil || len(plan.Changes) != 2 || len(plan.Books) != 1 || len(plan.Uploads) != 1 {
		t.Fatalf("initial sync: %+v, %v", plan, err)
	}
	if err := store.CommitKoboSync(ctx, device.ID, plan.PreviousPoint, `{"point":1}`, 1, plan.Changes, false); err != nil {
		t.Fatal(err)
	}
	if changed, err := service.PlanSync(ctx, device.ID); err != nil || len(changed.Changes) != 0 {
		t.Fatalf("unchanged sync: %+v, %v", changed, err)
	}
	if err := store.UpdateBookReadProgress(ctx, plan.Books[0], &on, nil); err != nil {
		t.Fatal(err)
	}
	if err := store.SoftDeleteKoboUpload(ctx, upload.ID); err != nil {
		t.Fatal(err)
	}
	plan, err = service.PlanSync(ctx, device.ID)
	if err != nil || len(plan.Changes) != 2 || !plan.Changes[0].IsRemoved || !plan.Changes[1].IsRemoved {
		t.Fatalf("sync removals for completed comic and deleted upload: %+v, %v", plan, err)
	}
	if err := os.WriteFile(filepath.Join(dir, "book.cbz"), raw.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	off := false
	if _, err := store.UpdateCollection(ctx, collection.ID, nil, nil, nil, &off); err != nil {
		t.Fatal(err)
	}
	converted, err := service.EnsureComic(ctx, device.ID, "book")
	if err != nil {
		t.Fatal(err)
	}
	if z := openTestEPUB(t, converted); len(z.File) != 7 {
		t.Fatalf("expected 7 entries in explicitly requested comic, got %d", len(z.File))
	}
	for _, id := range []string{"unknown-device", device.ID} {
		foreignCtx := database.WithUserScope(ctx, database.UserScope{UserID: "other"})
		if _, err := service.EnsureComic(foreignCtx, id, "book"); !errors.Is(err, sql.ErrNoRows) {
			t.Errorf("foreign device cache access: %v", err)
		}
	}
	if stats, err := pages.Stats(ctx); err != nil || stats[1].Files != 0 {
		t.Fatalf("Kobo conversion wrote online reader page cache: %+v, %v", stats, err)
	}
}
