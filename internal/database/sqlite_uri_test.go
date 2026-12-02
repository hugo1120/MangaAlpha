package database

import (
	"path/filepath"
	"runtime"
	"testing"
)

func TestSQLiteFileURI(t *testing.T) {
	const query = "mode=ro&_pragma=query_only(1)&key=%23"
	if got := SQLiteFileURI("D:/漫画#1/%20%?/a.db", query); got != "file:D:/漫画%231/%2520%25%3F/a.db?"+query {
		t.Errorf("SQLiteFileURI with query = %q", got)
	}
	if got := SQLiteFileURI("relative/#%20.db", ""); got != "file:relative/%23%2520.db" {
		t.Errorf("SQLiteFileURI without query = %q", got)
	}
}

func TestSQLiteOpenSpecialPath(t *testing.T) {
	dir := "漫画 #1 %20 100%"
	if runtime.GOOS != "windows" {
		dir += "?"
	}
	path := filepath.Join(t.TempDir(), dir, "main.db")
	store, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	ctx := t.Context()
	if err := store.SetSetting(ctx, "sqlite_uri_fixture", "stored"); err != nil {
		t.Fatal(err)
	}
	if value, err := store.GetSetting(ctx, "sqlite_uri_fixture"); err != nil || value != "stored" {
		t.Fatalf("setting = %q, err = %v", value, err)
	}
	var journalMode string
	var tempStore, foreignKeys, busyTimeout int
	err = store.db.QueryRowContext(ctx, `
SELECT (SELECT journal_mode FROM pragma_journal_mode),
       (SELECT temp_store FROM pragma_temp_store),
       (SELECT foreign_keys FROM pragma_foreign_keys),
       (SELECT timeout FROM pragma_busy_timeout)`).Scan(&journalMode, &tempStore, &foreignKeys, &busyTimeout)
	if err != nil || journalMode != "wal" || tempStore != 2 || foreignKeys != 1 || busyTimeout != 30000 {
		t.Fatalf("PRAGMAs = journal_mode %q, temp_store %d, foreign_keys %d, busy_timeout %d, err = %v",
			journalMode, tempStore, foreignKeys, busyTimeout, err)
	}
}
