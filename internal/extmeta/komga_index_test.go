package extmeta

import (
	"bytes"
	"database/sql"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/xJogger/fake-komga-115/internal/database"
	"github.com/xJogger/fake-komga-115/internal/importedcover"
)

const (
	komgaFixtureFolder = "[站在我身邊][椎名輕穗][東立][1卷全][完結][電子版][少女漫畫]"
	komgaFixtureStem   = "[站在我身邊][椎名輕穗][東立][電子版]（東立電子書城原档）"
)

func createKomgaOneShotFixture(t *testing.T, path string) []byte {
	t.Helper()
	cover := encodeTestPNG(t)
	createWave2BKomgaDB(t, path, encodeTestJPEG(t), cover)
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	execManagerFixture(t, db, `
ALTER TABLE THUMBNAIL_SERIES ADD COLUMN MEDIA_TYPE TEXT;
ALTER TABLE THUMBNAIL_BOOK ADD COLUMN MEDIA_TYPE TEXT;
INSERT INTO SERIES(ID, NAME, URL, ONESHOT) VALUES
 ('shot', ?, '/comics/0001.cbz', 1),
 ('homonym', 'A different edition', '/comics/0002.cbz', 1),
 ('book-only', 'Catalog 0003', '/comics/folder-0003', 0),
 ('short', 'Short Edition', '/comics/0004.cbz', 1);
INSERT INTO SERIES_METADATA(SERIES_ID, TITLE) VALUES
 ('shot', '站在我身邊 (全)'), ('homonym', '站在我身边（全一冊）'), ('book-only', '官方編目全名'), ('short', '光（全）');
INSERT INTO BOOK(ID, SERIES_ID, NAME, URL, NUMBER) VALUES
 ('shot-book', 'shot', ?, '/comics/0001.cbz', 1),
 ('homonym-book', 'homonym', 'Second Edition', '/comics/0002.cbz', 1),
 ('only-book', 'book-only', 'Archive Identity.zip', '/comics/Path%20Identity.zip', 1),
 ('short-book', 'short', 'Short Cover', '/comics/0004.cbz', 1);
INSERT INTO BOOK_METADATA(BOOK_ID, TITLE) VALUES
 ('shot-book', '站在我身邊'), ('only-book', '分冊特別標題[全1冊]');
INSERT INTO BOOK_METADATA_AUTHOR VALUES
 ('shot-book', '椎名輕穗', 'writer'), ('homonym-book', '另一位作者', 'writer'), ('short-book', '短篇作者', 'writer');
`, komgaFixtureStem)
	execManagerFixture(t, db, `
INSERT INTO THUMBNAIL_SERIES(ID, SERIES_ID, SELECTED, MEDIA_TYPE, THUMBNAIL) VALUES
 ('shot-empty', 'shot', 1, 'image/png', x''),
 ('shot-corrupt', 'shot', 0, 'image/jpeg', x'ff00'),
 ('homonym-empty', 'homonym', 1, 'image/png', x'');
INSERT INTO THUMBNAIL_BOOK(ID, BOOK_ID, SELECTED, MEDIA_TYPE, THUMBNAIL) VALUES
 ('book-empty', 'shot-book', 1, 'image/png', x''),
 ('book-usable', 'shot-book', 0, 'image/png', ?);
`, cover)
	return cover
}

func TestKomgaOneShotRetryMatchesAndImportsBookCover(t *testing.T) {
	ctx := t.Context()
	store, manager, root := newTestManager(t, ManagerOptions{})
	upstream := filepath.Join(root, "komga.sqlite")
	wantCover := createKomgaOneShotFixture(t, upstream)
	source := addManagerSource(t, manager, database.MetadataSource{
		Kind: KindOfflineSQLite, Name: "Komga one-shots", LocalPath: upstream, ImportCovers: true,
	})
	syncManagerFixture(t, manager, source, false, "success")
	seedMetadataLibrary(t, store, "one-shots", true)
	seedMetadataSeries(t, store, "shot", "one-shots", komgaFixtureFolder)
	seedWave2BBook(t, store, "local-shot", "shot", "one-shots", komgaFixtureStem+".cbz", 1)
	seedMetadataSeries(t, store, "book-only", "one-shots", "Unknown folder label")
	seedWave2BBook(t, store, "local-book-only", "book-only", "one-shots", "Archive Identity.cbz", 1)
	seedMetadataSeries(t, store, "title-author", "one-shots", "[站在我身边][椎名轻穗]")
	seedWave2BBook(t, store, "local-title-author", "title-author", "one-shots", "Independent Filename.cbz", 1)
	seedMetadataSeries(t, store, "wrong-author", "one-shots", "[站在我身邊][完全不同作者]")
	execManagerFixture(t, store.DB(), `
INSERT INTO series_metadata(series_id, scrape_status, updated_at) VALUES
 ('shot', 'unmatched', ''), ('book-only', 'unmatched', ''), ('title-author', 'unmatched', ''), ('wrong-author', 'unmatched', '');
`)
	if _, err := manager.SetLibrarySources(ctx, "one-shots", []string{source.ID}); err != nil {
		t.Fatal(err)
	}
	run := runChainFixture(t, manager, "one-shots", "retry_unmatched", nil)
	if run.Status != "success" || run.Matched != 3 || run.Unmatched != 1 {
		t.Fatalf("retry_unmatched = %+v", run)
	}
	for _, id := range []string{"shot", "book-only"} {
		if meta := readMetadata(t, store, id); meta.ExtEntryID != id || meta.MatchOrigin != "auto" || meta.ScrapeConfidence != 1 {
			t.Fatalf("unexpected binding for %s: %+v", id, meta)
		}
	}
	if meta := readMetadata(t, store, "title-author"); meta.ExtEntryID != "shot" || meta.ScrapeConfidence != 0.98 {
		t.Fatalf("binding by normalized title and author = %+v", meta)
	}
	if meta := readMetadata(t, store, "wrong-author"); meta.ExtEntryID != "" || meta.ScrapeStatus != database.ScrapeStatusUnmatched {
		t.Fatalf("homonym with conflicting author = %+v", meta)
	}
	covers, err := store.ListSeriesCoverCandidates(ctx, "shot")
	if err != nil || len(covers) != 1 || covers[0].CoverKind != database.CoverKindImportedFile {
		t.Fatalf("imported cover candidates = %+v, %v", covers, err)
	}
	path, ok := importedcover.Path(manager.importedCovers, covers[0].CoverRef)
	if got, err := os.ReadFile(path); !ok || err != nil || !bytes.Equal(got, wantCover) {
		t.Fatalf("imported series cover = %d bytes, %v", len(got), err)
	}
	entry, err := manager.entry(ctx, source.ID, "shot")
	if err != nil || !entry.HasCoverBlob {
		t.Fatalf("GetEntry with book cover = %+v, %v", entry, err)
	}
	entry, err = manager.entry(ctx, source.ID, "homonym")
	if err != nil || entry.HasCoverBlob {
		t.Fatalf("GetEntry with only an empty thumbnail = %+v, %v", entry, err)
	}
	if got, mime, err := manager.EntryCover(ctx, source.ID, "shot"); err != nil || mime != "image/png" || !bytes.Equal(got, wantCover) {
		t.Fatalf("preview fallback = %d bytes, %q, %v", len(got), mime, err)
	}

	sidecar := manager.sidecars[source.ID]
	for _, tt := range []struct {
		name    string
		authors []string
		want    string
	}{
		{"站在我身边", []string{"椎名轻穗"}, "shot"},
		{"站在我身邊", []string{"另一位作者"}, "homonym"},
		{"站在我身邊", []string{"完全不同作者"}, ""},
		{"站在我身邊", nil, ""},
		{"分冊特別標題", nil, "book-only"},
		{"光", nil, ""},
		{"光", []string{"短篇作者"}, "short"},
	} {
		entry, score, err := matchSidecarTitle(ctx, sidecar, []string{tt.name}, tt.authors, false)
		var id string
		if entry != nil {
			id = entry.EntryID
		}
		if err != nil || id != tt.want || id != "" && len(tt.authors) > 0 && score < 0.98 {
			t.Errorf("match %q with authors %v = %q, %v, %v, want %q", tt.name, tt.authors, id, score, err, tt.want)
		}
	}
	hits, err := sidecar.SearchByTitle(ctx, "Path Identity", 5)
	if err != nil || len(hits) == 0 || hits[0].EntryID != "book-only" || hits[0].Score < 0.95 {
		t.Fatalf("decoded book path key = %+v, %v", hits, err)
	}
	hits, err = sidecar.SearchByTitle(ctx, "椎名輕穗", 5)
	if err != nil || len(hits) == 0 || hits[0].EntryID != "shot" {
		t.Fatalf("author FTS recall = %+v, %v", hits, err)
	}
}

func TestKomgaGenericFilenamesCannotDisplaceTitleWithMatchingAuthor(t *testing.T) {
	names := []string{"01.cbz", "Vol.01.cbz", "v01.cbz", "第01卷.cbz", "第1话.cbz", "ch01.cbz", "ep01.cbz", "book01.cbz", "one-shot.cbz"}
	if keys := komgaFilenameKeys(names...); len(keys) != 0 {
		t.Fatalf("generic filenames produced exact keys: %v", keys)
	}
	upstream := filepath.Join(t.TempDir(), "komga.sqlite")
	createKomgaOneShotFixture(t, upstream)
	db, err := sql.Open("sqlite", upstream)
	if err != nil {
		t.Fatal(err)
	}
	execManagerFixture(t, db, `
UPDATE BOOK SET NAME='Vol.01',URL='/comics/Second%20Edition.cbz' WHERE ID='homonym-book';
UPDATE SERIES_METADATA SET TITLE='A different work' WHERE SERIES_ID='homonym';
UPDATE BOOK_METADATA_AUTHOR SET NAME='椎名輕穗' WHERE BOOK_ID='homonym-book';`)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	index := filepath.Join(t.TempDir(), "sidecar.db")
	if err := BuildSidecarIndex(ctx, upstream, index, SchemaKomgaSQLiteV1, nil); err != nil {
		t.Fatal(err)
	}
	sidecar, err := OpenSidecarStore("fixture", upstream, index, SchemaKomgaSQLiteV1)
	if err != nil {
		t.Fatal(err)
	}
	defer sidecar.Close()
	var count int
	if err := sidecar.sidecarDB.QueryRow(`
SELECT count(*) FROM ext_entry_keys WHERE match_kind=? AND norm_key IN ('vol01','0001')`, komgaFileKey).Scan(&count); err != nil || count != 0 {
		t.Fatalf("generic sidecar keys: %d, %v", count, err)
	}
	for _, name := range append(names, "Second Edition.cbz") {
		entry, score, err := sidecar.matchKomgaTitle(ctx, []string{"站在我身边"}, []string{"椎名轻穗"}, &komgaMatchHints{
			fileNames: []string{name}, singleVolume: true,
		})
		if err != nil || entry == nil || entry.EntryID != "shot" || score != 0.98 {
			t.Fatalf("with %q: entry = %+v, score = %v, err = %v", name, entry, score, err)
		}
	}
}

func TestKomgaSeriesThumbnailUsesValidSeriesBackupBeforeBookCover(t *testing.T) {
	ctx := t.Context()
	_, manager, root := newTestManager(t, ManagerOptions{})
	upstream := filepath.Join(root, "komga.sqlite")
	createKomgaOneShotFixture(t, upstream)
	want := encodeTestJPEG(t)
	db, err := sql.Open("sqlite", upstream)
	if err != nil {
		t.Fatal(err)
	}
	execManagerFixture(t, db, `
INSERT INTO THUMBNAIL_SERIES(ID,SERIES_ID,SELECTED,THUMBNAIL) VALUES
 ('shot-first','shot',1,zeroblob(?)), ('shot-usable','shot',0,?)`, maxSQLiteBlobCoverBytes+1, want)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	src := addManagerSource(t, manager, database.MetadataSource{
		Kind: KindOfflineSQLite, Name: "Komga thumbnails", LocalPath: upstream, ImportCovers: true,
	})
	syncManagerFixture(t, manager, src, false, "success")
	if got, mime, err := manager.EntryCover(ctx, src.ID, "shot"); err != nil || mime != "image/jpeg" || !bytes.Equal(got, want) {
		t.Fatalf("series preview fallback = %d bytes, %q, %v", len(got), mime, err)
	}
}

func TestStartupRecoversMissingSidecarFromLocalUpstreamOrBackup(t *testing.T) {
	for _, backup := range []bool{false, true} {
		name := "upstream present"
		if backup {
			name = "legacy staging backup"
		}
		t.Run(name, func(t *testing.T) {
			ctx := t.Context()
			store, m, root := newTestManager(t, ManagerOptions{})
			path := filepath.Join(root, "gallery.sqlite")
			createManagerGallery(t, path, "Blue River")
			raw, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			name := "Recovery fixture"
			src, err := m.ImportConfiguredSQLite(ctx, "", "gallery.sqlite", bytes.NewReader(raw), SourceConfig{Name: &name}, nil)
			if err != nil {
				t.Fatal(err)
			}
			m.Close()
			if err := os.Remove(m.indexPath(src.ID)); err != nil {
				t.Fatal(err)
			}
			if backup {
				staging, err := os.MkdirTemp(m.root, ".sync-")
				if err != nil {
					t.Fatal(err)
				}
				upstream := m.sqlitePath(src.ID)
				if err := os.Rename(upstream, filepath.Join(staging, filepath.Base(upstream)+".backup")); err != nil {
					t.Fatal(err)
				}
			}
			restarted, err := NewManager(store, nil, nil, root, nil, ManagerOptions{})
			if err != nil {
				t.Fatal(err)
			}
			defer restarted.Close()
			restarted.wg.Wait()
			saved, err := store.GetMetadataSource(ctx, src.ID)
			if err != nil || !saved.Ready || saved.EntryCount != src.EntryCount || saved.SidecarPath != src.SidecarPath {
				t.Fatalf("recovered source = %+v, %v", saved, err)
			}
			sidecar := restarted.sidecars[src.ID]
			if sidecar == nil {
				t.Fatal("recovered index was not loaded")
			}
			entry, err := sidecar.GetEntry(ctx, "101")
			if err != nil || entry.Title != "Blue River" {
				t.Fatalf("recovered entry = %+v, %v", entry, err)
			}
		})
	}
}

func TestStartupRecoversInterruptedSourcePublication(t *testing.T) {
	for _, tc := range []struct {
		name    string
		renamed int
		commit  bool
	}{
		{name: "upstream replaced", renamed: 1},
		{name: "both replaced", renamed: 2},
		{name: "database committed", renamed: 2, commit: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			store, m, root := newTestManager(t, ManagerOptions{})
			old := filepath.Join(root, "old.sqlite")
			createManagerGallery(t, old, "Blue River")
			raw, err := os.ReadFile(old)
			if err != nil {
				t.Fatal(err)
			}
			name := "Publication fixture"
			original, err := m.ImportConfiguredSQLite(ctx, "", "gallery.sqlite", bytes.NewReader(raw), SourceConfig{Name: &name}, nil)
			if err != nil {
				t.Fatal(err)
			}
			m.Close()

			replacement := filepath.Join(root, "new.sqlite")
			index := filepath.Join(root, "new.index.db")
			createManagerGallery(t, replacement, "Red Fortress")
			if err := BuildSidecarIndex(ctx, replacement, index, original.SchemaType, nil); err != nil {
				t.Fatal(err)
			}
			updated := original
			updated.LastUpdatedAt = timestamp()
			journal, err := m.prepareSourcePublication(updated)
			if err != nil {
				t.Fatal(err)
			}
			for i, path := range []string{replacement, index}[:tc.renamed] {
				if err := os.Rename(path, m.sourceArtifacts(original.ID)[i]); err != nil {
					t.Fatal(err)
				}
			}
			want := "Blue River"
			if tc.commit {
				if _, err := store.UpsertMetadataSource(ctx, updated); err != nil {
					t.Fatal(err)
				}
				want = "Red Fortress"
			}

			restarted, err := NewManager(store, nil, nil, root, nil, ManagerOptions{})
			if err != nil {
				t.Fatal(err)
			}
			defer restarted.Close()
			sidecar := restarted.sidecars[original.ID]
			if sidecar == nil {
				t.Fatal("published source did not load")
			}
			entry, err := sidecar.GetEntry(ctx, "101")
			if err != nil || entry.Title != want {
				t.Fatalf("upstream entry = %+v, %v, want %q", entry, err, want)
			}
			matches, err := sidecar.SearchByTitle(ctx, want, 10)
			if err != nil || len(matches) != 1 || matches[0].EntryID != "101" {
				t.Fatalf("index matches = %+v, %v, want entry 101 for %q", matches, err, want)
			}
			if _, err := os.Stat(journal); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("publication journal still present: %v", err)
			}
		})
	}
}

func TestKomgaStartupRebuildsLegacySidecar(t *testing.T) {
	for _, tt := range []struct {
		name         string
		upload, fail bool
	}{
		{name: "uploaded", upload: true},
		{name: "external"},
		{name: "failed external rebuild", fail: true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			ctx := t.Context()
			store, manager, root := newTestManager(t, ManagerOptions{})
			upstream := filepath.Join(root, "komga.sqlite")
			createKomgaOneShotFixture(t, upstream)
			seedMetadataLibrary(t, store, "legacy-library", true)
			seedMetadataSeries(t, store, "legacy-series", "legacy-library", "Legacy catalog entry")
			source := addManagerSource(t, manager, database.MetadataSource{
				Kind: KindOfflineSQLite, Name: "Legacy Komga", LocalPath: upstream, ImportCovers: true,
			})
			if !tt.upload {
				syncManagerFixture(t, manager, source, false, "success")
			} else {
				data, err := os.ReadFile(upstream)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := manager.ImportUploadedSQLite(ctx, source.ID, "komga.sqlite", bytes.NewReader(data), nil); err != nil {
					t.Fatal(err)
				}
			}
			manager.Close()
			indexPath := manager.indexPath(source.ID)
			db, err := sql.Open("sqlite", indexPath)
			if err != nil {
				t.Fatal(err)
			}
			execManagerFixture(t, db, `
DELETE FROM ext_meta WHERE key='komga_index_version';
DELETE FROM ext_entry_keys WHERE entry_id='shot';
ALTER TABLE ext_entry_keys DROP COLUMN match_kind;
DROP TABLE ext_komga_entries;
`)
			if err := db.Close(); err != nil {
				t.Fatal(err)
			}
			if tt.fail {
				db, err = sql.Open("sqlite", upstream)
				if err != nil {
					t.Fatal(err)
				}
				execManagerFixture(t, db, "ALTER TABLE BOOK_METADATA_AUTHOR RENAME COLUMN NAME TO INVALID_NAME")
				if err := db.Close(); err != nil {
					t.Fatal(err)
				}
			}
			previous, err := store.GetMetadataSource(ctx, source.ID)
			if err != nil {
				t.Fatal(err)
			}

			var log bytes.Buffer
			restarted, err := NewManager(store, nil, nil, root, slog.New(slog.NewTextHandler(&log, nil)), ManagerOptions{})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(restarted.Close)
			done := make(chan struct{})
			go func() {
				restarted.wg.Wait()
				close(done)
			}()
			deadline := time.After(5 * time.Second)
		querying:
			for {
				result, err := restarted.SearchCandidates(ctx, "legacy-series", source.ID, komgaFixtureStem)
				if err != nil {
					t.Fatalf("search during startup rebuild: %v", err)
				}
				var found bool
				for _, entry := range result.Candidates.([]*Entry) {
					found = found || entry.EntryID == "shot"
				}
				if !found {
					t.Fatal("legacy filename became unsearchable during startup rebuild")
				}
				select {
				case <-done:
					break querying
				case <-deadline:
					t.Fatal("startup rebuild did not finish")
				default:
				}
			}
			want := komgaIndexVersion
			if tt.fail {
				want = "1"
				if !strings.Contains(log.String(), "metadata sidecar rebuild failed") {
					t.Fatalf("missing rebuild warning: %s", log.String())
				}
			}
			saved, err := store.GetMetadataSource(ctx, source.ID)
			if err != nil || !saved.Ready || saved.LastError != "" || sourceGeneration(saved) != sourceGeneration(previous) {
				t.Fatalf("saved source after rebuild = %+v, %v", saved, err)
			}
			onDisk, err := OpenSidecarStore(source.ID, "", indexPath, "")
			if err != nil {
				t.Fatal(err)
			}
			defer onDisk.Close()
			current := restarted.sidecars[source.ID]
			if current.KomgaIndexVersion() != want || onDisk.KomgaIndexVersion() != want {
				t.Fatalf("in-memory version = %q, on disk = %q, want %q", current.KomgaIndexVersion(), onDisk.KomgaIndexVersion(), want)
			}
			if !tt.fail {
				entry, _, err := matchSidecarTitle(ctx, current, []string{"站在我身边"}, []string{"椎名轻穗"}, false)
				if err != nil || entry == nil || entry.EntryID != "shot" {
					t.Fatalf("v2 title match after restart = %+v, %v", entry, err)
				}
			}
		})
	}
}
