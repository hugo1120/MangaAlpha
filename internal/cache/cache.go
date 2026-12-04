package cache

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"database/sql/driver"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/xJogger/fake-komga-115/internal/database"
	"golang.org/x/sync/semaphore"
)

const (
	TypeRange   = "range"
	TypePage    = "page"
	TypePDFPage = "pdf-pages"
)

const rangeWriteGrace = 1500 * time.Millisecond

type Manager struct {
	store *database.Store
	root  string

	pageWrites   sync.Mutex
	rangeWrites  *semaphore.Weighted
	mu           sync.Mutex
	inflight     map[flightKey]*flight
	statsCleanup atomic.Uint64
}

type flightKey struct {
	cacheType, key string
	optional       bool
}

type flight struct {
	done chan struct{}
	data []byte
	hit  bool
	err  error
}

func New(store *database.Store, root string) (*Manager, error) {
	for _, cacheType := range []string{TypeRange, TypePage, TypePDFPage} {
		if err := os.MkdirAll(filepath.Join(root, cacheType), 0o700); err != nil {
			return nil, err
		}
	}
	return &Manager{store: store, root: root, rangeWrites: semaphore.NewWeighted(1), inflight: make(map[flightKey]*flight)}, nil
}

func (m *Manager) GetOrLoad(
	ctx context.Context,
	cacheType, key string,
	maxBytes int64,
	loader func(context.Context) ([]byte, error),
) ([]byte, bool, error) {
	data, hit, joined, err := m.getOrLoad(ctx, cacheType, key, maxBytes, loader)
	if joined && ctx.Err() == nil && (errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled)) {
		// A background load can have a shorter lifetime than this caller.
		data, hit, _, err = m.getOrLoad(ctx, cacheType, key, maxBytes, loader)
	}
	return data, hit, err
}

func (m *Manager) getOrLoad(
	ctx context.Context,
	cacheType, key string,
	maxBytes int64,
	loader func(context.Context) ([]byte, error),
) (data []byte, hit, joined bool, err error) {
	if data, ok, err := m.Get(ctx, cacheType, key); err != nil || ok {
		return data, ok, false, err
	}
	flightKey := flightKey{cacheType, key, database.OptionalCacheWrites(ctx)}
	m.mu.Lock()
	if existing := m.inflight[flightKey]; existing != nil {
		m.mu.Unlock()
		select {
		case <-ctx.Done():
			return nil, false, true, ctx.Err()
		case <-existing.done:
			if err := ctx.Err(); err != nil {
				return nil, false, true, err
			}
			return existing.data, false, true, existing.err
		}
	}
	current := &flight{done: make(chan struct{})}
	m.inflight[flightKey] = current
	m.mu.Unlock()

	load := func() {
		// Another loader may have committed between the lookup and registration.
		data, hit, err := m.Get(ctx, cacheType, key)
		if err == nil && !hit {
			data, err = loader(ctx)
			if err == nil {
				writeCtx := ctx
				if cacheType == TypeRange {
					var cancel context.CancelFunc
					writeCtx, cancel = context.WithTimeout(context.WithoutCancel(ctx), rangeWriteGrace)
					defer cancel()
				}
				err = m.put(writeCtx, cacheType, key, data, maxBytes, true)
				if cacheType == TypeRange && database.OptionalCacheWrites(ctx) && errors.Is(err, context.DeadlineExceeded) {
					err = nil // The downloaded block can still be used by an active caller.
				}
			}
		}
		current.data, current.hit, current.err = data, hit, err
		m.mu.Lock()
		delete(m.inflight, flightKey)
		close(current.done)
		m.mu.Unlock()
	}
	if cacheType == TypeRange {
		go load()
		select {
		case <-ctx.Done():
			return nil, false, false, ctx.Err()
		case <-current.done:
			if err := ctx.Err(); err != nil {
				return nil, false, false, err
			}
		}
	} else {
		load()
	}
	return current.data, current.hit, false, current.err
}

func (m *Manager) Get(ctx context.Context, cacheType, key string) ([]byte, bool, error) {
	return m.GetFresh(ctx, cacheType, key, 0)
}

// GetFresh returns a miss for a cache file older than maxAge. A zero age allows any entry.
func (m *Manager) GetFresh(ctx context.Context, cacheType, key string, maxAge time.Duration) ([]byte, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	path := m.path(cacheType, key)
	if maxAge > 0 {
		info, err := os.Stat(path)
		if errors.Is(err, fs.ErrNotExist) {
			return nil, false, nil
		}
		if err != nil {
			return nil, false, err
		}
		if time.Since(info.ModTime()) > maxAge {
			return nil, false, nil
		}
	}
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, _ = m.store.DB().ExecContext(ctx, `
UPDATE cache_entries SET last_access_at=? WHERE cache_key=? AND cache_type=?`,
		now, key, cacheType)
	return data, true, ctx.Err()
}

func (m *Manager) Put(ctx context.Context, cacheType, key string, data []byte, maxBytes int64) error {
	return m.put(ctx, cacheType, key, data, maxBytes, false)
}

func (m *Manager) put(ctx context.Context, cacheType, key string, data []byte, maxBytes int64, fromLoad bool) error {
	if cacheType == TypePage || cacheType == TypePDFPage {
		m.pageWrites.Lock()
		defer m.pageWrites.Unlock()
	}
	path := m.path(cacheType, key)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	temp, err := os.CreateTemp(filepath.Dir(path), ".cache-*")
	if err != nil {
		return err
	}
	tempName := temp.Name()
	defer os.Remove(tempName)
	if err := temp.Chmod(0o600); err != nil {
		temp.Close()
		return err
	}
	if _, err := temp.Write(data); err != nil {
		temp.Close()
		return err
	}
	if err := temp.Sync(); err != nil {
		temp.Close()
		return err
	}
	if err := temp.Close(); err != nil {
		return err
	}
	if cacheType == TypeRange {
		if err := m.rangeWrites.Acquire(ctx, 1); err != nil {
			return err
		}
		defer m.rangeWrites.Release(1)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if fromLoad {
		// Strict and best-effort loads do not share a flight. Keep an entry
		// published by the other load even if this caller cannot write to SQLite.
		if _, err := os.Stat(path); err == nil {
			return nil
		}
	}
	var db cacheQueries = m.store.DB()
	if fromLoad && cacheType == TypeRange {
		conn, release, err := rangeWriteConnection(ctx, m.store.DB())
		if err != nil {
			return database.OptionalCacheWriteError(ctx, "prepare range cache write", err)
		}
		defer release()
		db = conn
	}
	if err := os.Rename(tempName, path); err != nil {
		return err
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err = db.ExecContext(ctx, `
INSERT INTO cache_entries(cache_key,cache_type,path,size,last_access_at,created_at)
VALUES(?,?,?,?,?,?)
ON CONFLICT(cache_key) DO UPDATE SET
 cache_type=excluded.cache_type,path=excluded.path,size=excluded.size,last_access_at=excluded.last_access_at`,
		key, cacheType, path, len(data), now, now)
	if err != nil {
		_ = m.remove(cacheType, key)
		if fromLoad {
			return database.OptionalCacheWriteError(ctx, "upsert "+cacheType+" cache entry", err)
		}
		return err
	}
	err = m.enforceLimit(ctx, db, cacheType, maxBytes)
	if fromLoad {
		return database.OptionalCacheWriteError(ctx, "enforce "+cacheType+" cache limit", err)
	}
	return err
}

func (m *Manager) Clear(ctx context.Context, cacheType string) error {
	defer m.statsCleanup.Add(1)
	types := []string{cacheType}
	if cacheType == "" || cacheType == "all" {
		types = []string{TypeRange, TypePage, TypePDFPage}
	} else if cacheType == TypePage {
		types = []string{TypePage, TypePDFPage}
	}
	if cacheType != TypeRange {
		m.pageWrites.Lock()
		defer m.pageWrites.Unlock()
	}
	if cacheType == TypeRange || cacheType == "" || cacheType == "all" {
		if err := m.rangeWrites.Acquire(ctx, 1); err != nil {
			return err
		}
		defer m.rangeWrites.Release(1)
	}
	for _, item := range types {
		if item != TypeRange && item != TypePage && item != TypePDFPage {
			return fmt.Errorf("unknown cache type %q", item)
		}
		if err := os.RemoveAll(filepath.Join(m.root, item)); err != nil {
			return err
		}
		if err := os.MkdirAll(filepath.Join(m.root, item), 0o700); err != nil {
			return err
		}
		if _, err := m.store.DB().ExecContext(ctx,
			`DELETE FROM cache_entries WHERE cache_type=?`, item); err != nil {
			return err
		}
	}
	return nil
}

// StatsCleanupRevision changes when a cleanup may have removed cached files.
func (m *Manager) StatsCleanupRevision() uint64 {
	return m.statsCleanup.Load()
}

func (m *Manager) Stats(ctx context.Context) ([]database.CacheStats, error) {
	rows, err := m.store.DB().QueryContext(ctx, `
SELECT cache_type,count(*),coalesce(sum(size),0) FROM cache_entries GROUP BY cache_type`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	stats := map[string]database.CacheStats{
		TypeRange: {Type: TypeRange},
		TypePage:  {Type: TypePage},
	}
	for rows.Next() {
		var item database.CacheStats
		if err := rows.Scan(&item.Type, &item.Files, &item.Bytes); err != nil {
			return nil, err
		}
		if item.Type == TypePDFPage {
			item.Type = TypePage
		}
		aggregate := stats[item.Type]
		aggregate.Files += item.Files
		aggregate.Bytes += item.Bytes
		stats[item.Type] = aggregate
	}
	return []database.CacheStats{stats[TypeRange], stats[TypePage]}, rows.Err()
}

func (m *Manager) EnforceLimit(ctx context.Context, cacheType string, maxBytes int64) error {
	switch cacheType {
	case TypePage, TypePDFPage:
		m.pageWrites.Lock()
		defer m.pageWrites.Unlock()
	case TypeRange:
		if err := m.rangeWrites.Acquire(ctx, 1); err != nil {
			return err
		}
		defer m.rangeWrites.Release(1)
	default:
		return fmt.Errorf("unknown cache type %q", cacheType)
	}
	defer m.statsCleanup.Add(1)
	return m.enforceLimit(ctx, m.store.DB(), cacheType, maxBytes)
}

// DeleteBookPages removes cached decrypted/decompressed page entries belonging to
// the specified book IDs (matching cache_key prefix "<bookID>:").
func (m *Manager) DeleteBookPages(ctx context.Context, bookIDs []string) error {
	if m == nil || len(bookIDs) == 0 {
		return nil
	}
	m.pageWrites.Lock()
	defer m.pageWrites.Unlock()
	defer m.statsCleanup.Add(1)
	seen := make(map[string]bool, len(bookIDs))
	for _, bookID := range bookIDs {
		if bookID == "" || seen[bookID] {
			continue
		}
		seen[bookID] = true
		prefix := bookID + ":"
		rows, err := m.store.DB().QueryContext(ctx, `
SELECT cache_key, cache_type FROM cache_entries
WHERE cache_type IN (?,?) AND cache_key >= ? AND cache_key < ?`,
			TypePage, TypePDFPage, prefix, bookID+";")
		if err != nil {
			return err
		}
		type item struct{ key, cacheType string }
		var victims []item
		for rows.Next() {
			var v item
			if err := rows.Scan(&v.key, &v.cacheType); err != nil {
				rows.Close()
				return err
			}
			victims = append(victims, v)
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		rows.Close()
		for _, v := range victims {
			if err := m.remove(v.cacheType, v.key); err != nil {
				return err
			}
			if _, err := m.store.DB().ExecContext(ctx,
				`DELETE FROM cache_entries WHERE cache_key=? AND cache_type IN (?,?)`, v.key, TypePage, TypePDFPage); err != nil {
				return err
			}
		}
	}
	return nil
}

func (m *Manager) path(cacheType, key string) string {
	return filepath.Join(m.root, entryPath(cacheType, key))
}

func entryPath(cacheType, key string) string {
	sum := sha256.Sum256([]byte(cacheType + "\x00" + key))
	name := hex.EncodeToString(sum[:])
	return filepath.Join(cacheType, name[:2], name[2:]+".cache")
}

// Remove only the derived entry within this cache, regardless of the path in SQLite.
func (m *Manager) remove(cacheType, key string) error {
	switch cacheType {
	case TypeRange, TypePage, TypePDFPage:
	default:
		return fmt.Errorf("unknown cache type %q", cacheType)
	}
	root, err := os.OpenRoot(m.root)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer root.Close()
	err = root.Remove(entryPath(cacheType, key))
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}

type cacheQueries interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

// SQLite's native busy handler can outlast the Go context deadline. Limit its
// wait on this connection for the detached write, then restore the pool setting.
func rangeWriteConnection(ctx context.Context, db *sql.DB) (*sql.Conn, func(), error) {
	conn, err := db.Conn(ctx)
	if err != nil {
		return nil, nil, err
	}
	var previous int64
	if err := conn.QueryRowContext(ctx, "PRAGMA busy_timeout").Scan(&previous); err != nil {
		conn.Close()
		return nil, nil, err
	}
	deadline, _ := ctx.Deadline()
	busyMillis := min(previous, max(0, time.Until(deadline).Milliseconds()))
	if busyMillis == previous {
		return conn, func() { conn.Close() }, nil
	}
	if _, err := conn.ExecContext(ctx, fmt.Sprintf("PRAGMA busy_timeout=%d", busyMillis)); err != nil {
		_ = conn.Raw(func(any) error { return driver.ErrBadConn })
		conn.Close()
		return nil, nil, err
	}
	return conn, func() {
		defer conn.Close()
		if _, err := conn.ExecContext(context.WithoutCancel(ctx), fmt.Sprintf("PRAGMA busy_timeout=%d", previous)); err != nil {
			_ = conn.Raw(func(any) error { return driver.ErrBadConn })
		}
	}, nil
}

func (m *Manager) enforceLimit(ctx context.Context, db cacheQueries, cacheType string, maxBytes int64) error {
	if maxBytes <= 0 {
		return nil
	}
	other := cacheType
	switch cacheType {
	case TypePage:
		other = TypePDFPage
	case TypePDFPage:
		other = TypePage
	}
	var total int64
	if err := db.QueryRowContext(ctx,
		`SELECT coalesce(sum(size),0) FROM cache_entries WHERE cache_type IN (?,?)`, cacheType, other).Scan(&total); err != nil {
		return err
	}
	if total <= maxBytes {
		return nil
	}
	rows, err := db.QueryContext(ctx, `
SELECT cache_key,cache_type,size FROM cache_entries
WHERE cache_type IN (?,?) ORDER BY last_access_at ASC`, cacheType, other)
	if err != nil {
		return err
	}
	defer rows.Close()
	type victim struct {
		key, cacheType string
		size           int64
	}
	var victims []victim
	for rows.Next() && total > maxBytes {
		var item victim
		if err := rows.Scan(&item.key, &item.cacheType, &item.size); err != nil {
			return err
		}
		victims = append(victims, item)
		total -= item.size
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if err := rows.Close(); err != nil {
		return err
	}
	for _, item := range victims {
		if err := m.remove(item.cacheType, item.key); err != nil {
			return err
		}
		if _, err := db.ExecContext(ctx,
			`DELETE FROM cache_entries WHERE cache_key=? AND cache_type IN (?,?)`, item.key, cacheType, other); err != nil {
			return fmt.Errorf("evict cache entry: %w", err)
		}
	}
	return nil
}
