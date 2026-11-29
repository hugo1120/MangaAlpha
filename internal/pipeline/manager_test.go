package pipeline

import (
	"archive/zip"
	"bytes"
	"context"
	"database/sql"
	"image"
	"image/color"
	"image/png"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/xJogger/fake-komga-115/internal/archive"
	"github.com/xJogger/fake-komga-115/internal/bangumi"
	"github.com/xJogger/fake-komga-115/internal/cache"
	"github.com/xJogger/fake-komga-115/internal/database"
	"github.com/xJogger/fake-komga-115/internal/extmeta"
	"github.com/xJogger/fake-komga-115/internal/oneonefive"
	"github.com/xJogger/fake-komga-115/internal/scanner"
	"github.com/xJogger/fake-komga-115/internal/thumbnail"
	"github.com/xJogger/fake-komga-115/internal/webdav"
)

func makeTinyCBZ(t *testing.T, dst string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		t.Fatal(err)
	}
	img := image.NewRGBA(image.Rect(0, 0, 8, 8))
	img.Set(0, 0, color.RGBA{100, 150, 200, 255})
	var pngBuf bytes.Buffer
	_ = png.Encode(&pngBuf, img)

	f, err := os.Create(dst)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(f)
	w, err := zw.Create("01.png")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = w.Write(pngBuf.Bytes())
	_ = zw.Close()
	_ = f.Close()
}

func TestScheduleSlotDueLocalTime(t *testing.T) {
	loc := time.Local
	// Wednesday 2026-11-18 03:02:00 local
	now := time.Date(2026, 11, 18, 3, 2, 0, 0, loc)
	if now.Weekday() != time.Wednesday {
		t.Fatalf("expected Wednesday, got %v", now.Weekday())
	}

	daily := database.LibrarySchedule{
		LibraryID: "l1", Enabled: true, Frequency: "daily", TimeOfDay: "03:00",
	}
	slot, due := ScheduleSlotDue(daily, now)
	if !due || slot != "2026-11-18@03:00" {
		t.Fatalf("daily due=%v slot=%q", due, slot)
	}
	// Idempotent: same slot key must not re-fire
	daily.LastSlotKey = slot
	if _, due2 := ScheduleSlotDue(daily, now); due2 {
		t.Fatalf("expected same slot not to double-fire")
	}
	// Outside 10-minute window must not fire
	if _, dueLate := ScheduleSlotDue(database.LibrarySchedule{
		LibraryID: "l1", Enabled: true, Frequency: "daily", TimeOfDay: "03:00",
	}, time.Date(2026, 11, 18, 3, 15, 0, 0, loc)); dueLate {
		t.Fatalf("expected slot outside 10m window not to fire")
	}
	// Weekly: wrong weekday must not fire, matching Wednesday fires
	weeklyWrong := database.LibrarySchedule{
		LibraryID: "l1", Enabled: true, Frequency: "weekly", Weekday: int(time.Sunday), TimeOfDay: "03:00",
	}
	if _, ok := ScheduleSlotDue(weeklyWrong, now); ok {
		t.Fatalf("weekly wrong weekday should not fire")
	}
	weeklyOK := database.LibrarySchedule{
		LibraryID: "l1", Enabled: true, Frequency: "weekly", Weekday: int(time.Wednesday), TimeOfDay: "03:00",
	}
	wSlot, ok := ScheduleSlotDue(weeklyOK, now)
	if !ok || !strings.Contains(wSlot, "-w3@03:00") {
		t.Fatalf("weekly matching weekday due=%v slot=%q", ok, wSlot)
	}
}

func TestPipelineSkipWithoutBangumiOfflineDBAbortOnEmptyMountAndUnionSelectedMembers(t *testing.T) {
	tmp := t.TempDir()
	topDir := filepath.Join(tmp, "TopLocal")
	bottomDir := filepath.Join(tmp, "BottomBackup")
	makeTinyCBZ(t, filepath.Join(topDir, "Manga1", "Vol 01.cbz"))
	makeTinyCBZ(t, filepath.Join(bottomDir, "Manga1", "Vol 02.cbz"))

	store, err := database.Open(filepath.Join(tmp, "pipe.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	ctx := context.Background()
	if err := store.UpsertLibrary(ctx, database.Library{
		ID: "lib_top", Name: "本地上层", ProviderType: database.ProviderLocal,
		RootCID: "local:" + topDir, RootPath: topDir, Enabled: true,
	}); err != nil {
		t.Fatal(err)
	}
	if err := store.UpsertLibrary(ctx, database.Library{
		ID: "lib_bot", Name: "备份下层", ProviderType: database.ProviderLocal,
		RootCID: "local:" + bottomDir, RootPath: bottomDir, Enabled: true,
	}); err != nil {
		t.Fatal(err)
	}

	client := oneonefive.New(store, logger)
	wdMgr := webdav.NewManager()
	scanMgr := scanner.NewWithWebDAV(store, client, wdMgr, logger)
	defer scanMgr.Close()
	cacheMgr, err := cache.New(store, filepath.Join(tmp, "cache"))
	if err != nil {
		t.Fatal(err)
	}
	archSvc := archive.NewServiceWithWebDAV(store, client, wdMgr, cacheMgr, logger)
	defer archSvc.Close()
	thumbSvc, err := thumbnail.New(store, filepath.Join(tmp, "thumbs", "series"), logger)
	if err != nil {
		t.Fatal(err)
	}
	coverMgr := thumbnail.NewBatchManager(store, archSvc, thumbSvc, logger)
	defer coverMgr.Close()
	bgmSvc, err := bangumi.NewService(store, filepath.Join(tmp, "bangumi"), logger)
	if err != nil {
		t.Fatal(err)
	}
	defer bgmSvc.Close()

	pipeMgr := New(store, scanMgr, bgmSvc, coverMgr, logger)
	pipeMgr.pollInterval = 25 * time.Millisecond
	defer pipeMgr.Close()

	waitPipe := func(runID string) database.PipelineRun {
		deadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadline) {
			cur, err := pipeMgr.Run(ctx, runID)
			if err != nil {
				t.Fatal(err)
			}
			if cur.Status != "queued" && cur.Status != "running" {
				return cur
			}
			time.Sleep(30 * time.Millisecond)
		}
		t.Fatalf("pipeline %s timed out", runID)
		return database.PipelineRun{}
	}

	// 1. Standalone physical library with AutoBangumi=true & AutoCoverLimit=5, but NO Bangumi offline DB:
	// must complete scan, then SKIP both Bangumi scrape and cover generation!
	if _, err := store.UpsertLibrarySchedule(ctx, database.LibrarySchedule{
		LibraryID: "lib_top", Enabled: true, Frequency: "daily", TimeOfDay: "03:00",
		AutoBangumi: true, AutoCoverLimit: 5,
	}); err != nil {
		t.Fatal(err)
	}
	run1, err := pipeMgr.Start(ctx, "lib_top", "manual")
	if err != nil {
		t.Fatal(err)
	}
	done1 := waitPipe(run1.ID)
	if done1.Status != "success" || done1.BangumiRunID != "" || done1.CoverRunID != "" || !strings.Contains(done1.Summary, "跳过") {
		t.Fatalf("expected success skipping bangumi+cover without offline DB, got %+v", done1)
	}
	if st, _ := thumbSvc.Stats(ctx); st.Files != 0 {
		t.Fatalf("expected 0 covers generated when Bangumi offline DB is absent, got %d", st.Files)
	}

	// 2. Empty mount protection: wipe topDir entries -> pipeline scan fails -> pipeline aborts cleanly
	if err := os.RemoveAll(filepath.Join(topDir, "Manga1")); err != nil {
		t.Fatal(err)
	}
	run2, err := pipeMgr.Start(ctx, "lib_top", "manual")
	if err != nil {
		t.Fatal(err)
	}
	done2 := waitPipe(run2.ID)
	if done2.Status != "failed" || done2.Stage != "scan" || !strings.Contains(done2.Error, "empty") {
		t.Fatalf("expected pipeline abort on empty-mount scan failure, got %+v", done2)
	}

	// Restore topDir + scan bottomDir once, then create Union Library selecting ONLY lib_top in schedule!
	makeTinyCBZ(t, filepath.Join(topDir, "Manga1", "Vol 01.cbz"))
	makeTinyCBZ(t, filepath.Join(topDir, "Manga1", "Vol 03.cbz"))
	if sRun, err := scanMgr.StartLibrary(ctx, "lib_bot", "manual"); err != nil {
		t.Fatal(err)
	} else {
		for {
			cur, _ := scanMgr.Run(ctx, sRun.ID)
			if cur.Status == "success" {
				break
			}
			time.Sleep(25 * time.Millisecond)
		}
	}

	unionLib, _, err := store.CreateUnionLibrary(ctx, "主联合库", true, []string{"lib_top", "lib_bot"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.UpsertLibrarySchedule(ctx, database.LibrarySchedule{
		LibraryID: unionLib.ID, Enabled: true, Frequency: "daily", TimeOfDay: "04:00",
		ScanMemberLibraryIDs: []string{"lib_top"}, // ONLY scan top local layer!
		AutoBangumi:          true,
		AutoCoverLimit:       0,
	}); err != nil {
		t.Fatal(err)
	}

	meta, err := extmeta.NewManager(store, bgmSvc, nil, tmp, logger, extmeta.ManagerOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer meta.Close()
	pipeMgr.SetMetadataManager(meta)
	run3, err := pipeMgr.Start(ctx, unionLib.ID, "scheduled")
	if err != nil {
		t.Fatal(err)
	}
	done3 := waitPipe(run3.ID)
	if done3.Status != "success" || len(done3.ScanRunIDs) != 1 || done3.BangumiRunID != "" ||
		!strings.Contains(done3.Summary, "目标书库暂无已就绪离线元数据索引，已跳过刮削与补封面") {
		t.Fatalf("expected union pipeline scanning ONLY 1 selected sub-library, got %+v", done3)
	}
	// Verify Vol 03 from topDir + Vol 02 from bottomDir + Vol 01 from topDir are all present (3 vols total!)
	uBooks, total, err := store.BooksPage(ctx, database.BookQuery{LibraryIDs: []string{unionLib.ID}, Unpaged: true})
	if err != nil || total != 3 || len(uBooks) != 3 {
		t.Fatalf("expected 3 books in union library after pipeline refresh, err=%v total=%d len=%d", err, total, len(uBooks))
	}
}

func TestPipelineScrapesWithOnlyExternalOfflineSource(t *testing.T) {
	ctx := t.Context()
	tmp := t.TempDir()
	mangaDir := filepath.Join(tmp, "Manga")
	makeTinyCBZ(t, filepath.Join(mangaDir, "Blue River", "Vol 01.cbz"))
	makeTinyCBZ(t, filepath.Join(mangaDir, "Unknown Work", "Vol 01.cbz"))
	store, err := database.Open(filepath.Join(tmp, "catalog.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	lib := database.Library{
		ID: "local", Name: "Local", ProviderType: database.ProviderLocal,
		RootCID: "local:" + mangaDir, RootPath: mangaDir, Enabled: true,
	}
	if err := store.UpsertLibrary(ctx, lib); err != nil {
		t.Fatal(err)
	}
	if _, err := store.UpsertLibrarySchedule(ctx, database.LibrarySchedule{
		LibraryID: lib.ID, Enabled: true, Frequency: "daily", TimeOfDay: "04:00",
		AutoBangumi: true, AutoCoverLimit: 5,
	}); err != nil {
		t.Fatal(err)
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	client := oneonefive.New(store, logger)
	webdavMgr := webdav.NewManager()
	scanMgr := scanner.NewWithWebDAV(store, client, webdavMgr, logger)
	defer scanMgr.Close()
	cacheMgr, err := cache.New(store, filepath.Join(tmp, "cache"))
	if err != nil {
		t.Fatal(err)
	}
	archiveSvc := archive.NewServiceWithWebDAV(store, client, webdavMgr, cacheMgr, logger)
	defer archiveSvc.Close()
	thumbSvc, err := thumbnail.New(store, filepath.Join(tmp, "thumbs"), logger)
	if err != nil {
		t.Fatal(err)
	}
	coverMgr := thumbnail.NewBatchManager(store, archiveSvc, thumbSvc, logger)
	defer coverMgr.Close()
	bgm, err := bangumi.NewService(store, filepath.Join(tmp, "bangumi"), logger)
	if err != nil {
		t.Fatal(err)
	}
	defer bgm.Close()
	meta, err := extmeta.NewManager(store, bgm, nil, tmp, logger, extmeta.ManagerOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer meta.Close()

	sourcePath := filepath.Join(tmp, "external.sqlite")
	upstream, err := sql.Open("sqlite", sourcePath)
	if err != nil {
		t.Fatal(err)
	}
	_, err = upstream.Exec(`
CREATE TABLE entries (
 id TEXT PRIMARY KEY, title TEXT, title_alt TEXT, authors TEXT, summary TEXT, tags TEXT,
 category TEXT, cover_url TEXT, rating REAL, is_nsfw INTEGER, updated_at INTEGER, extra_json TEXT
);
INSERT INTO entries(id,title,cover_url,is_nsfw)
VALUES('101','Blue River','https://covers.example.test/101.png',0)`)
	closeErr := upstream.Close()
	if err != nil || closeErr != nil {
		t.Fatalf("create external metadata fixture: %v, close: %v", err, closeErr)
	}
	src, err := meta.AddCustomSource(ctx, database.MetadataSource{
		Kind: extmeta.KindOfflineSQLite, Name: "Offline catalog", LocalPath: sourcePath, Enabled: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := meta.StartSourceSync(ctx, src.ID, false); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(8 * time.Second)
	for {
		sync := meta.Syncs()[0]
		if sync.CompletedAt != "" {
			if sync.Status != "success" {
				t.Fatalf("external source sync = %+v", sync)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("external source sync did not finish")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, err := meta.SetLibrarySources(ctx, lib.ID, []string{src.ID}); err != nil {
		t.Fatal(err)
	}
	if bgm.ArchiveStatus().Ready {
		t.Fatal("fixture should have no Bangumi archive")
	}
	pipeline := New(store, scanMgr, bgm, coverMgr, logger)
	pipeline.SetMetadataManager(meta)
	defer pipeline.Close()
	run, err := pipeline.Start(ctx, lib.ID, "scheduled")
	if err != nil {
		t.Fatal(err)
	}
	deadline = time.Now().Add(10 * time.Second)
	for {
		run, err = pipeline.Run(ctx, run.ID)
		if err != nil {
			t.Fatal(err)
		}
		if run.CompletedAt != nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("pipeline did not finish: %+v", run)
		}
		time.Sleep(15 * time.Millisecond)
	}
	if run.Status != "success" || !strings.HasPrefix(run.BangumiRunID, "ext_") || run.CoverRunID == "" ||
		!strings.Contains(run.Summary, "多源刮削命中 1 / 未命中 1") {
		t.Fatalf("external source pipeline = %+v", run)
	}
	scrape, err := meta.ScrapeRunByID(ctx, run.BangumiRunID)
	if err != nil || scrape.Matched != 1 || scrape.Unmatched != 1 || scrape.AllowOnline ||
		scrape.Mode != bangumi.ScrapeModeIncremental {
		t.Fatalf("pipeline scrape = %+v, err = %v", scrape, err)
	}
	cover, err := coverMgr.Run(ctx, run.CoverRunID)
	if err != nil || cover.TotalSeries != 1 || cover.GeneratedCount != 1 {
		t.Fatalf("pipeline cover = %+v, err = %v", cover, err)
	}
}

func TestPipelineJoinsManualMemberScanAndQueuedUnionRefresh(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	tmp := t.TempDir()
	store, err := database.Open(filepath.Join(tmp, "pipeline.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	makeLocal := func(id string) database.Library {
		lib := database.Library{ID: id, Name: id, ProviderType: database.ProviderLocal,
			RootCID: id, RootPath: t.TempDir(), Enabled: true}
		if err := store.UpsertLibrary(ctx, lib); err != nil {
			t.Fatal(err)
		}
		return lib
	}
	blocker, member := makeLocal("blocker"), makeLocal("member")
	makeTinyCBZ(t, filepath.Join(member.RootPath, "Work", "01.cbz"))
	union, _, err := store.CreateUnionLibrary(ctx, "Union", true, []string{member.ID})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.UpsertLibrarySchedule(ctx, database.LibrarySchedule{
		LibraryID: union.ID, TimeOfDay: "03:00", ScanMemberLibraryIDs: []string{member.ID},
	}); err != nil {
		t.Fatal(err)
	}

	scans := scanner.New(store, nil, logger)
	defer scans.Close()
	pipelines := New(store, scans, nil, nil, logger)
	defer pipelines.Close()
	// Stop the worker at two completion boundaries so the pipeline sees the
	// existing manual run first and the automatically queued refresh next.
	blockerDone, memberDone := make(chan struct{}), make(chan struct{})
	allowMember, allowRefresh := make(chan struct{}), make(chan struct{})
	defer cancel() // Unblock the completion listener before closing the managers.
	scans.AddCompletionListener(func(libraryID, _, trigger, _ string) {
		if trigger != "manual" {
			return
		}
		switch libraryID {
		case blocker.ID:
			close(blockerDone)
			select {
			case <-allowMember:
			case <-ctx.Done():
			}
		case member.ID:
			close(memberDone)
			select {
			case <-allowRefresh:
			case <-ctx.Done():
			}
		}
	})
	await := func(gate <-chan struct{}) {
		t.Helper()
		select {
		case <-gate:
		case <-ctx.Done():
			t.Fatal("scan completion gate was not reached")
		}
	}

	if _, err := scans.StartLibrary(ctx, blocker.ID, "manual"); err != nil {
		t.Fatal(err)
	}
	await(blockerDone)
	manual, err := scans.StartLibrary(ctx, member.ID, "manual")
	if err != nil {
		t.Fatal(err)
	}
	pipeline, err := pipelines.Start(ctx, union.ID, "manual")
	if err != nil {
		t.Fatal(err)
	}
	waitPipeline := func(stage, status string, ready func(database.PipelineRun) bool) database.PipelineRun {
		t.Helper()
		ticker := time.NewTicker(5 * time.Millisecond)
		defer ticker.Stop()
		for {
			run, err := pipelines.Run(ctx, pipeline.ID)
			if err != nil {
				t.Fatal(err)
			}
			if run.Stage == stage && run.Status == status && (ready == nil || ready(run)) {
				return run
			}
			if run.Status == "failed" || run.Status == "canceled" {
				t.Fatalf("pipeline stopped early: %+v", run)
			}
			select {
			case <-ctx.Done():
				t.Fatalf("pipeline did not reach %s/%s: %+v", stage, status, run)
			case <-ticker.C:
			}
		}
	}
	if pipeline.ProviderType != database.ProviderUnion {
		t.Fatalf("pipeline source = %+v", pipeline)
	}
	// Wait until the pipeline actually attaches to the queued manual scan before releasing the blocker.
	waitPipeline("scan", "running", func(run database.PipelineRun) bool {
		return len(run.ScanRunIDs) == 1 && run.ScanRunIDs[0] == manual.ID
	})
	close(allowMember)
	await(memberDone)
	waiting := waitPipeline("union_refresh", "running", nil)
	if len(waiting.ScanRunIDs) != 1 || waiting.ScanRunIDs[0] != manual.ID {
		t.Fatalf("pipeline did not reuse manual scan: %+v", waiting)
	}
	refreshID := scans.ActiveOrQueuedRunID(union.ID)
	refresh, err := scans.Run(ctx, refreshID)
	if err != nil || refresh.Status != "queued" || refresh.TriggerType != "union_refresh" {
		t.Fatalf("union refresh did not wait on the scanner queue: %+v, %v", refresh, err)
	}
	_, count, err := store.BooksPage(ctx, database.BookQuery{LibraryIDs: []string{union.ID}, Unpaged: true})
	if err != nil || count != 0 {
		t.Fatalf("union materialized while scanner was blocked: count=%d err=%v", count, err)
	}
	close(allowRefresh)
	done := waitPipeline("done", "success", nil)
	if done.ProviderType != database.ProviderUnion || !strings.Contains(done.Summary, "联合库合并 1 部/1 册") {
		t.Fatalf("pipeline result = %+v", done)
	}
	runs, err := pipelines.Runs(ctx, 10)
	if err != nil || len(runs) != 1 || runs[0].ProviderType != database.ProviderUnion {
		t.Fatalf("pipeline history = %+v, %v", runs, err)
	}
	runsInScanner, err := scans.Runs(ctx, 10)
	if err != nil || len(runsInScanner) != 3 {
		t.Fatalf("expected blocker, manual scan and one union refresh, got %+v, %v", runsInScanner, err)
	}
}
