package database

import (
	"path/filepath"
	"strings"
)

var sqliteURIPathEscaper = strings.NewReplacer("%", "%25", "?", "%3F", "#", "%23")

// SQLiteFileURI builds a SQLite file URI from a filesystem path and an optional
// query string (without the leading question mark).
func SQLiteFileURI(path, query string) string {
	dsn := "file:" + sqliteURIPathEscaper.Replace(filepath.ToSlash(path))
	if query != "" {
		dsn += "?" + query
	}
	return dsn
}
