package cache

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/xJogger/fake-komga-115/internal/database"
)

const (
	TypeRange   = "range"
	TypePage    = "page"
	TypePDFPage = "pdf-pages"
)

type Manager struct {
	store *database.Store
	root  string

	pageWrites  sync.Mutex
	rangeWrites sync.Mutex
	mu          sync.Mutex
	inflight    map[flightKey]*flight
}

type flightKey struct {
	cacheType, key string
	optional       bool
}

type flight struct {
	done chan struct{}
	data []byte
	err  error
}

func New(store *database.Store, root string) (*Manager, error) {
	for _, cacheType := range []string{TypeRange, TypePage, TypePDFPage} {
		if err := os.MkdirAll(filepath.Join(root, cacheType), 0o700); err != nil {
			return nil, err
		}
	}
	return &Manager{store: store, root: root, inflight: make(map[flightKey]*flight)}, nil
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

	// A previous loader may have finished between the initial lookup and
	// registration of this flight.
	data, hit, err = m.Get(ctx, cacheType, key)
	if err == nil && !hit {
		data, err = loader(ctx)
		if err == nil {
			err = m.put(ctx, cacheType, key, data, maxBytes, true)
		}
	}
	current.data, current.err = data, err
	m.mu.Lock()
	delete(m.inflight, flightKey)
	m.mu.Unlock()
	close(current.done)
	return data, hit, false, err
}

func (m *Manager) Get(ctx context.Context, cacheType, key string) ([]byte, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	path := m.path(cacheType, key)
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
		m.rangeWrites.Lock()
		defer m.rangeWrites.Unlock()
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
	if err := os.Rename(tempName, path); err != nil {
		return err
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err = m.store.DB().ExecContext(ctx, `
INSERT INTO cache_entries(cache_key,cache_type,path,size,last_access_at,created_at)
VALUES(?,?,?,?,?,?)
ON CONFLICT(cache_key) DO UPDATE SET
 cache_type=excluded.cache_type,path=excluded.path,size=excluded.size,last_access_at=excluded.last_access_at`,
		key, cacheType, path, len(data), now, now)
	if err != nil {
		_ = os.Remove(path)
		if fromLoad {
			return database.OptionalCacheWriteError(ctx, "upsert "+cacheType+" cache entry", err)
		}
		return err
	}
	err = m.enforceLimit(ctx, cacheType, maxBytes)
	if fromLoad {
		return database.OptionalCacheWriteError(ctx, "enforce "+cacheType+" cache limit", err)
	}
	return err
}

func (m *Manager) Clear(ctx context.Context, cacheType string) error {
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
		m.rangeWrites.Lock()
		defer m.rangeWrites.Unlock()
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
		m.rangeWrites.Lock()
		defer m.rangeWrites.Unlock()
	default:
		return fmt.Errorf("unknown cache type %q", cacheType)
	}
	return m.enforceLimit(ctx, cacheType, maxBytes)
}

// DeleteBookPages removes cached decrypted/decompressed page entries belonging to
// the specified book IDs (matching cache_key prefix "<bookID>:").
func (m *Manager) DeleteBookPages(ctx context.Context, bookIDs []string) error {
	if m == nil || len(bookIDs) == 0 {
		return nil
	}
	m.pageWrites.Lock()
	defer m.pageWrites.Unlock()
	seen := make(map[string]bool, len(bookIDs))
	for _, bookID := range bookIDs {
		if bookID == "" || seen[bookID] {
			continue
		}
		seen[bookID] = true
		prefix := bookID + ":"
		rows, err := m.store.DB().QueryContext(ctx, `
SELECT cache_key, path FROM cache_entries
WHERE cache_type IN (?,?) AND cache_key >= ? AND cache_key < ?`,
			TypePage, TypePDFPage, prefix, bookID+";")
		if err != nil {
			return err
		}
		type item struct{ key, path string }
		var victims []item
		for rows.Next() {
			var v item
			if err := rows.Scan(&v.key, &v.path); err != nil {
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
			_ = os.Remove(v.path)
			if _, err := m.store.DB().ExecContext(ctx,
				`DELETE FROM cache_entries WHERE cache_key=? AND cache_type IN (?,?)`, v.key, TypePage, TypePDFPage); err != nil {
				return err
			}
		}
	}
	return nil
}

func (m *Manager) path(cacheType, key string) string {
	sum := sha256.Sum256([]byte(cacheType + "\x00" + key))
	name := hex.EncodeToString(sum[:])
	return filepath.Join(m.root, cacheType, name[:2], name[2:]+".cache")
}

func (m *Manager) enforceLimit(ctx context.Context, cacheType string, maxBytes int64) error {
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
	if err := m.store.DB().QueryRowContext(ctx,
		`SELECT coalesce(sum(size),0) FROM cache_entries WHERE cache_type IN (?,?)`, cacheType, other).Scan(&total); err != nil {
		return err
	}
	if total <= maxBytes {
		return nil
	}
	rows, err := m.store.DB().QueryContext(ctx, `
SELECT cache_key,path,size FROM cache_entries
WHERE cache_type IN (?,?) ORDER BY last_access_at ASC`, cacheType, other)
	if err != nil {
		return err
	}
	defer rows.Close()
	type victim struct {
		key, path string
		size      int64
	}
	var victims []victim
	for rows.Next() && total > maxBytes {
		var item victim
		if err := rows.Scan(&item.key, &item.path, &item.size); err != nil {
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
		if _, err := m.store.DB().ExecContext(ctx,
			`DELETE FROM cache_entries WHERE cache_key=? AND cache_type IN (?,?)`, item.key, cacheType, other); err != nil {
			return fmt.Errorf("evict cache entry: %w", err)
		}
		_ = os.Remove(item.path)
	}
	return nil
}
