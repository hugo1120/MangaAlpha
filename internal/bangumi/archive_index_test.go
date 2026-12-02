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
