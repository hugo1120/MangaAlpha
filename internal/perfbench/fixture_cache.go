package perfbench

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"

	"github.com/xJogger/fake-komga-115/internal/database"
)

func cachedBase(ctx context.Context, cacheDir, out string, options Options, spec scaleSpec) (Manifest, error) {
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		return Manifest{}, err
	}
	fingerprint, err := schemaFingerprint(ctx, out)
	if err != nil {
		return Manifest{}, err
	}
	key := fmt.Sprintf("fixture-v%d-%s-%d-%s-analyze-%t", fixtureVersion, options.Scale, options.Seed, fingerprint, options.Analyze)
	entry := filepath.Join(cacheDir, key)
	info, err := os.Lstat(entry)
	if errors.Is(err, os.ErrNotExist) {
		stage, err := os.MkdirTemp(cacheDir, ".building-*")
		if err != nil {
			return Manifest{}, err
		}
		defer os.RemoveAll(stage)
		if _, err := buildBase(ctx, stage, options, spec); err != nil {
			return Manifest{}, err
		}
		if err := os.Rename(stage, entry); err != nil {
			// An independent builder can win the publish race.
			if info, statErr := os.Lstat(entry); statErr != nil || !info.IsDir() {
				return Manifest{}, err
			}
		}
	} else if err != nil {
		return Manifest{}, err
	} else if !info.IsDir() {
		return Manifest{}, errors.New("fixture cache entry is not a directory")
	}
	m, err := readManifest(entry)
	if err != nil {
		return Manifest{}, err
	}
	if m.Scale != options.Scale || m.Seed != options.Seed || m.Analyze != options.Analyze || m.Slots.SyntheticWebDAVLibraryID != "" {
		return Manifest{}, errors.New("fixture cache entry does not match its key")
	}
	return m, copyFixture(ctx, entry, out)
}

func schemaFingerprint(ctx context.Context, scratch string) (string, error) {
	dir, err := os.MkdirTemp(scratch, ".schema-*")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(dir)
	store, err := database.Open(dbPath(dir))
	if err != nil {
		return "", err
	}
	defer store.Close()
	rows, err := store.DB().QueryContext(ctx, `SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE sql IS NOT NULL
ORDER BY type,name`)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	h := sha256.New()
	for rows.Next() {
		var kind, name, table, ddl string
		if err := rows.Scan(&kind, &name, &table, &ddl); err != nil {
			return "", err
		}
		fmt.Fprintf(h, "%q %q %q %q\n", kind, name, table, ddl)
	}
	return hex.EncodeToString(h.Sum(nil)), rows.Err()
}

func openFixtureFile(path string) (*os.File, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("fixture file is not a regular file: %s", filepath.Base(path))
	}
	return os.Open(path)
}

func readFixtureFile(path string) ([]byte, error) {
	f, err := openFixtureFile(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(f)
}

// Copy only artifacts produced by the generator, excluding sessions, cache
// blocks, WAL sidecars and runtime state. Both callers use a closed fixture DB.
func copyFixture(ctx context.Context, source, target string) error {
	for _, dir := range []string{"data", filepath.Join("data", bangumiDir), "archives"} {
		info, err := os.Lstat(filepath.Join(source, dir))
		if err != nil {
			return err
		}
		if !info.IsDir() {
			return fmt.Errorf("invalid fixture directory %s", dir)
		}
	}
	for _, suffix := range []string{"-wal", "-journal"} {
		info, err := os.Lstat(dbPath(source) + suffix)
		if err == nil && info.Size() > 0 {
			return errors.New("fixture database has pending journal data")
		}
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	for _, rel := range []string{dbPath(""), bangumiPath(""), filepath.Join("archives", cbzName),
		filepath.Join("archives", pdfName), filepath.Join("archives", encName)} {
		if err := copyFixtureFile(ctx, filepath.Join(source, rel), filepath.Join(target, rel)); err != nil {
			return err
		}
	}
	thumbs := filepath.Join("data", "thumbnails")
	info, err := os.Lstat(filepath.Join(source, thumbs))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return errors.New("invalid fixture thumbnails directory")
	}
	return filepath.WalkDir(filepath.Join(source, thumbs), func(path string, info fs.DirEntry, err error) error {
		if err != nil || info.IsDir() {
			return err
		}
		rel, err := filepath.Rel(source, path)
		if err != nil {
			return err
		}
		return copyFixtureFile(ctx, path, filepath.Join(target, rel))
	})
}

func copyFixtureFile(ctx context.Context, source, target string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	in, err := openFixtureFile(source)
	if err != nil {
		return err
	}
	defer in.Close()
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		return err
	}
	out, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, err = io.Copy(out, in)
	return errors.Join(err, out.Close())
}

// Open a copy whose production schema has already been initialized.
func sqlOpenFixture(dir string) (*sql.DB, error) {
	dsn := database.SQLiteFileURI(dbPath(dir), "mode=rw&_txlock=immediate&_pragma=busy_timeout(30000)&_pragma=foreign_keys(1)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)&_pragma=cache_size(-16384)&_pragma=temp_store(MEMORY)")
	db, err := sql.Open("sqlite", dsn)
	if err == nil {
		db.SetMaxOpenConns(1)
	}
	return db, err
}
