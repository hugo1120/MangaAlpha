package bangumi

import (
	"database/sql"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/xJogger/fake-komga-115/internal/database"
)

func TestArchiveIndexSQLiteSpecialPath(t *testing.T) {
	root := t.TempDir()
	dirName := "漫画 #1 %20 100%"
	if runtime.GOOS != "windows" {
		dirName += "?"
	}
	dir := filepath.Join(root, dirName)
	dump := filepath.Join(root, "fixture.zip")
	writeSyntheticBangumiZip(t, dump)

	index, err := NewArchiveIndex(dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = index.Close() })
	ctx := t.Context()
	if err := index.ImportFromZipFile(ctx, dump, "fixture.zip", "2025-01-01T00:00:00Z"); err != nil {
		t.Fatal(err)
	}
	if !index.Ready() {
		t.Fatal("archive index is not ready after import")
	}
	if err := index.Close(); err != nil {
		t.Fatal(err)
	}

	// Force a local terms upgrade on the next open to cover both URI modes.
	writer, err := sql.Open("sqlite", database.SQLiteFileURI(index.dbPath, "mode=rw"))
	if err != nil {
		t.Fatal(err)
	}
	_, err = writer.ExecContext(ctx, "UPDATE meta SET value='0' WHERE key='terms_schema_version'")
	closeErr := writer.Close()
	if err != nil || closeErr != nil {
		t.Fatalf("set old terms version: %v, close: %v", err, closeErr)
	}
	reopened, err := NewArchiveIndex(dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	if !reopened.Ready() {
		t.Fatal("archive index is not ready after reopening")
	}
	subject, found, err := reopened.SubjectByID(ctx, 100)
	if err != nil || !found || subject.Name != "SLAM DUNK" {
		t.Fatalf("subject = %+v, found = %v, err = %v", subject, found, err)
	}
	var schemaVersion string
	err = reopened.db.QueryRowContext(ctx, "SELECT value FROM meta WHERE key='terms_schema_version'").Scan(&schemaVersion)
	if err != nil || schemaVersion != currentTermsSchemaVersion {
		t.Fatalf("upgraded terms version = %q, err = %v", schemaVersion, err)
	}
	var queryOnly int
	if err := reopened.db.QueryRowContext(ctx, "PRAGMA query_only").Scan(&queryOnly); err != nil || queryOnly != 1 {
		t.Fatalf("query_only = %d, err = %v", queryOnly, err)
	}
}

func TestArchiveIndexCountMetadata(t *testing.T) {
	dir := t.TempDir()
	dump := filepath.Join(dir, "fixture.zip")
	writeSyntheticBangumiZip(t, dump)
	ctx := t.Context()

	open := func() *ArchiveIndex {
		t.Helper()
		index, err := NewArchiveIndex(dir, nil)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = index.Close() })
		return index
	}
	check := func(index *ArchiveIndex, subjects int64, tankobons int) {
		t.Helper()
		if status := index.Status(); !status.Ready || status.SubjectCount != subjects || status.TankobonRelationCount != tankobons {
			t.Fatalf("archive counts = %+v, want %d subjects and %d tankobon relations", status, subjects, tankobons)
		}
	}
	metadata := func(index *ArchiveIndex, key string, want int64) {
		t.Helper()
		var got int64
		if err := index.db.QueryRowContext(ctx, "SELECT value FROM meta WHERE key=?", key).Scan(&got); err != nil || got != want {
			t.Fatalf("metadata %s = %d, %v, want %d", key, got, err, want)
		}
	}

	index := open()
	for range 2 {
		if err := index.ImportFromZipFile(ctx, dump, "fixture.zip", "2025-01-01T00:00:00Z"); err != nil {
			t.Fatal(err)
		}
		check(index, 5, 1)
		metadata(index, archiveSubjectCountKey, 5)
		metadata(index, archiveTankobonCountKey, 1)
	}
	if err := index.Close(); err != nil {
		t.Fatal(err)
	}

	editLocalArchive(t, dir, `
DELETE FROM meta WHERE key='subject_count';
UPDATE meta SET value='-1' WHERE key='tankobon_relation_count';`)
	legacy := open()
	check(legacy, 5, 1)
	metadata(legacy, archiveSubjectCountKey, 5)
	metadata(legacy, archiveTankobonCountKey, 1)
	if err := legacy.Close(); err != nil {
		t.Fatal(err)
	}

	// Distinct valid values make a startup recount observable.
	editLocalArchive(t, dir, `
UPDATE meta SET value='6' WHERE key='subject_count';
UPDATE meta SET value='0' WHERE key='tankobon_relation_count';`)
	cached := open()
	check(cached, 6, 0)
	if err := cached.Close(); err != nil {
		t.Fatal(err)
	}

	editLocalArchive(t, dir, `
DELETE FROM meta WHERE key IN ('subject_count','tankobon_relation_count');
CREATE TRIGGER fixture_readonly_counts BEFORE INSERT ON meta
WHEN NEW.key IN ('subject_count','tankobon_relation_count')
BEGIN SELECT RAISE(ABORT, 'fixture prevents count backfill'); END;`)
	fallback := open()
	check(fallback, 5, 1)
	if err := fallback.Close(); err != nil {
		t.Fatal(err)
	}

	editLocalArchive(t, dir, `
DROP TRIGGER fixture_readonly_counts;
DROP TABLE bgm_subject_relations;`)
	upgraded := open()
	check(upgraded, 5, 0)
	metadata(upgraded, archiveSubjectCountKey, 5)
	metadata(upgraded, archiveTankobonCountKey, 0)
}
