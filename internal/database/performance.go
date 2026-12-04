package database

import (
	"context"
	"database/sql"
	"sync/atomic"
	"time"

	"golang.org/x/sync/singleflight"
)

func (s *Store) RecordArchiveIndexBuild(
	ctx context.Context,
	bookID, version, indexJSON string,
	pageCount int,
	duration time.Duration,
) error {
	now := nowText()
	_, err := s.db.ExecContext(ctx, `
INSERT INTO zip_indexes(
 book_id,version,page_count,index_json,index_duration_ns,created_at,updated_at
) VALUES(?,?,?,?,?,?,?)
ON CONFLICT(book_id) DO UPDATE SET
 version=excluded.version,
 page_count=excluded.page_count,
 index_json=excluded.index_json,
 index_duration_ns=excluded.index_duration_ns,
 updated_at=excluded.updated_at`,
		bookID, version, pageCount, indexJSON, maxDurationNS(duration), now, now)
	if err == nil {
		s.InvalidateGlobalPerformance()
	}
	return err
}

func (s *Store) ArchiveIndexRaw(ctx context.Context, bookID string) (string, bool, error) {
	var raw string
	err := s.db.QueryRowContext(ctx,
		`SELECT index_json FROM zip_indexes WHERE book_id=?`, bookID).Scan(&raw)
	if err != nil {
		if err == sql.ErrNoRows {
			return "", false, nil
		}
		return "", false, err
	}
	return raw, true, nil
}

func (s *Store) ArchiveIndexRawForVersion(
	ctx context.Context,
	bookID, version string,
) (string, bool, error) {
	var raw string
	err := s.db.QueryRowContext(ctx,
		`SELECT index_json FROM zip_indexes WHERE book_id=? AND version=?`,
		bookID, version).Scan(&raw)
	if err != nil {
		if err == sql.ErrNoRows {
			return "", false, nil
		}
		return "", false, err
	}
	return raw, true, nil
}

func (s *Store) HasArchiveIndexVersion(
	ctx context.Context,
	bookID, version string,
) (bool, error) {
	var exists int
	err := s.db.QueryRowContext(ctx, `
SELECT 1 FROM zip_indexes WHERE book_id=? AND version=?`, bookID, version).Scan(&exists)
	if err != nil {
		if err == sql.ErrNoRows {
			return false, nil
		}
		return false, err
	}
	return true, nil
}

// ArchiveIndexVersions returns cached versions for book IDs selected by the caller.
func (s *Store) ArchiveIndexVersions(ctx context.Context, bookIDs []string) (map[string]string, error) {
	versions := make(map[string]string, len(bookIDs))
	for _, chunk := range chunkStrings(bookIDs, sqlInChunkSize) {
		args := make([]any, len(chunk))
		for i, id := range chunk {
			args[i] = id
		}
		rows, err := s.db.QueryContext(ctx,
			`SELECT book_id,version FROM zip_indexes WHERE book_id IN `+Placeholders(len(chunk)), args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var id, version string
			if err := rows.Scan(&id, &version); err != nil {
				rows.Close()
				return nil, err
			}
			versions[id] = version
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	return versions, nil
}

func (s *Store) DeleteArchiveIndex(ctx context.Context, bookID string) error {
	return s.deleteArchiveIndexes(ctx, `DELETE FROM zip_indexes WHERE book_id=?`, bookID)
}

func (s *Store) ClearArchiveIndexes(ctx context.Context) error {
	return s.deleteArchiveIndexes(ctx, `DELETE FROM zip_indexes`)
}

func (s *Store) deleteArchiveIndexes(ctx context.Context, query string, args ...any) error {
	result, err := s.db.ExecContext(ctx, query, args...)
	if err == nil {
		if changed, countErr := result.RowsAffected(); changed > 0 || countErr != nil {
			s.invalidateArchiveIndexStats()
		}
	}
	return err
}

func (s *Store) ArchiveIndexStats(
	ctx context.Context,
	bookID string,
) (ArchiveIndexStats, bool, error) {
	var stats ArchiveIndexStats
	var updated string
	var durationNS int64
	err := s.db.QueryRowContext(ctx, `
SELECT book_id,version,page_count,index_duration_ns,updated_at
FROM zip_indexes WHERE book_id=?`, bookID).Scan(
		&stats.BookID, &stats.Version, &stats.PageCount, &durationNS, &updated,
	)
	if err != nil {
		if err == sql.ErrNoRows {
			return ArchiveIndexStats{}, false, nil
		}
		return ArchiveIndexStats{}, false, err
	}
	stats.Duration = time.Duration(durationNS)
	stats.HasDuration = durationNS > 0
	stats.CompletedAt = parseTime(updated)
	return stats, true, nil
}

func (s *Store) ArchiveIndexStatsBySeries(
	ctx context.Context,
	seriesID string,
) (map[string]ArchiveIndexStats, error) {
	rows, err := s.db.QueryContext(ctx, `
SELECT z.book_id,z.version,z.page_count,z.index_duration_ns,z.updated_at,
 b.name,b.number_sort,b.series_id,b.library_id
FROM books b
CROSS JOIN zip_indexes z ON z.book_id=b.id
WHERE b.series_id=?`, seriesID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]ArchiveIndexStats{}
	for rows.Next() {
		var stats ArchiveIndexStats
		var updated string
		var durationNS int64
		if err := rows.Scan(
			&stats.BookID, &stats.Version, &stats.PageCount, &durationNS, &updated,
			&stats.BookName, &stats.BookNumber, &stats.BookSeriesID, &stats.BookLibraryID,
		); err != nil {
			return nil, err
		}
		stats.Duration = time.Duration(durationNS)
		stats.HasDuration = durationNS > 0
		stats.CompletedAt = parseTime(updated)
		out[stats.BookID] = stats
	}
	return out, rows.Err()
}

func (s *Store) RecordBookDownload(
	ctx context.Context,
	book Book,
	bytes int64,
	duration time.Duration,
) error {
	if bytes <= 0 || duration <= 0 {
		return nil
	}
	_, err := s.db.ExecContext(ctx, `
INSERT INTO book_download_stats(book_id,series_id,bytes,duration_ns,samples,updated_at)
SELECT id,series_id,?,?,1,? FROM books WHERE id=?
ON CONFLICT(book_id) DO UPDATE SET
 series_id=excluded.series_id,
 bytes=book_download_stats.bytes+excluded.bytes,
 duration_ns=book_download_stats.duration_ns+excluded.duration_ns,
 samples=book_download_stats.samples+1,
 updated_at=excluded.updated_at`,
		bytes, maxDurationNS(duration), nowText(), book.ID)
	if err == nil {
		s.InvalidateGlobalPerformance()
	}
	return err
}

func (s *Store) BookDownloadStats(
	ctx context.Context,
	bookID string,
) (DownloadStats, bool, error) {
	var stats DownloadStats
	var updated string
	var durationNS int64
	err := s.db.QueryRowContext(ctx, `
SELECT book_id,series_id,bytes,duration_ns,samples,updated_at
FROM book_download_stats WHERE book_id=?`, bookID).Scan(
		&stats.BookID, &stats.SeriesID, &stats.Bytes, &durationNS,
		&stats.Samples, &updated,
	)
	if err != nil {
		if err == sql.ErrNoRows {
			return DownloadStats{}, false, nil
		}
		return DownloadStats{}, false, err
	}
	stats.Duration = time.Duration(durationNS)
	stats.UpdatedAt = parseTime(updated)
	stats.HasDownload = stats.Bytes > 0 && stats.Duration > 0
	return stats, true, nil
}

func (s *Store) BookDownloadStatsBySeries(
	ctx context.Context,
	seriesID string,
) (map[string]DownloadStats, error) {
	rows, err := s.db.QueryContext(ctx, `
SELECT book_id,series_id,bytes,duration_ns,samples,updated_at
FROM book_download_stats WHERE series_id=?`, seriesID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]DownloadStats{}
	for rows.Next() {
		var stats DownloadStats
		var updated string
		var durationNS int64
		if err := rows.Scan(
			&stats.BookID, &stats.SeriesID, &stats.Bytes, &durationNS,
			&stats.Samples, &updated,
		); err != nil {
			return nil, err
		}
		stats.Duration = time.Duration(durationNS)
		stats.UpdatedAt = parseTime(updated)
		stats.HasDownload = stats.Bytes > 0 && stats.Duration > 0
		out[stats.BookID] = stats
	}
	return out, rows.Err()
}

func (s *Store) SeriesPerformance(
	ctx context.Context,
	seriesID string,
	currentVersions map[string]string,
) (SeriesPerformanceStats, error) {
	var stats SeriesPerformanceStats
	var coverDurationNS sql.NullInt64
	var coverUpdated sql.NullString
	if err := s.db.QueryRowContext(ctx, `
SELECT count(*) FROM books WHERE series_id=?`, seriesID).Scan(&stats.BooksCount); err != nil {
		return SeriesPerformanceStats{}, err
	}
	rows, err := s.db.QueryContext(ctx, `
SELECT z.book_id,z.version,z.index_duration_ns,z.updated_at
FROM books b
CROSS JOIN zip_indexes z ON z.book_id=b.id
WHERE b.series_id=?`, seriesID)
	if err != nil {
		return SeriesPerformanceStats{}, err
	}
	var totalIndexDuration time.Duration
	for rows.Next() {
		var bookID, version, updated string
		var durationNS int64
		if err := rows.Scan(&bookID, &version, &durationNS, &updated); err != nil {
			rows.Close()
			return SeriesPerformanceStats{}, err
		}
		if currentVersions != nil && currentVersions[bookID] != version {
			continue
		}
		stats.IndexedBooksCount++
		if durationNS > 0 {
			stats.IndexDurationCount++
			totalIndexDuration += time.Duration(durationNS)
		}
		completedAt := parseTime(updated)
		if completedAt.After(stats.IndexLatestAt) {
			stats.IndexLatestAt = completedAt
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return SeriesPerformanceStats{}, err
	}
	if err := rows.Close(); err != nil {
		return SeriesPerformanceStats{}, err
	}
	if stats.IndexDurationCount > 0 {
		stats.IndexAverage = totalIndexDuration / time.Duration(stats.IndexDurationCount)
	}

	err = s.db.QueryRowContext(ctx, `
SELECT generation_duration_ns,updated_at FROM series_thumbnails WHERE series_id=?`,
		seriesID).Scan(&coverDurationNS, &coverUpdated)
	if err != nil && err != sql.ErrNoRows {
		return SeriesPerformanceStats{}, err
	}
	if coverDurationNS.Valid && coverDurationNS.Int64 > 0 {
		stats.HasCoverDuration = true
		stats.CoverDuration = time.Duration(coverDurationNS.Int64)
	}
	if coverUpdated.Valid {
		stats.CoverCompletedAt = parseTime(coverUpdated.String)
	}

	var downloadNS int64
	var updated sql.NullString
	err = s.db.QueryRowContext(ctx, `
SELECT coalesce(sum(bytes),0),coalesce(sum(duration_ns),0),coalesce(sum(samples),0),
 max(updated_at)
FROM book_download_stats WHERE series_id=?`, seriesID).Scan(
		&stats.DownloadBytes, &downloadNS, &stats.DownloadSamples, &updated,
	)
	if err != nil {
		return SeriesPerformanceStats{}, err
	}
	stats.DownloadDuration = time.Duration(downloadNS)
	stats.HasDownload = stats.DownloadBytes > 0 && stats.DownloadDuration > 0
	if updated.Valid {
		stats.DownloadLatestAt = parseTime(updated.String)
	}
	return stats, nil
}

type globalPerformanceCache struct {
	version atomic.Uint64
	entry   atomic.Pointer[globalPerformanceEntry]
	load    singleflight.Group
}

type globalPerformanceEntry struct {
	version uint64
	stats   GlobalPerformanceStats
}

// InvalidateGlobalPerformance is called after committing writes to the
// aggregate's inputs, including thumbnail writes owned by the cover service.
func (s *Store) InvalidateGlobalPerformance() {
	s.performance.version.Add(1)
}

// ArchiveIndexCleanupRevision tracks archive index removals, including catalog
// operations that may delete indexes via foreign key cascades.
func (s *Store) ArchiveIndexCleanupRevision() uint64 {
	return s.archiveIndexCleanup.Load()
}

func (s *Store) invalidateArchiveIndexStats() {
	s.InvalidateGlobalPerformance()
	s.archiveIndexCleanup.Add(1)
}

func (s *Store) GlobalPerformance(ctx context.Context) (GlobalPerformanceStats, error) {
	for range 3 {
		if err := ctx.Err(); err != nil {
			return GlobalPerformanceStats{}, err
		}
		version := s.performance.version.Load()
		if entry := s.performance.entry.Load(); entry != nil && entry.version == version {
			return entry.stats, nil
		}
		ch := s.performance.load.DoChan("global", func() (any, error) {
			version := s.performance.version.Load()
			if entry := s.performance.entry.Load(); entry != nil && entry.version == version {
				return entry, nil
			}
			calc, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
			defer cancel()
			stats, err := s.queryGlobalPerformance(calc)
			if err != nil {
				return nil, err
			}
			entry := &globalPerformanceEntry{version, stats}
			if s.performance.version.Load() == version {
				s.performance.entry.Store(entry)
			}
			return entry, nil
		})
		select {
		case <-ctx.Done():
			return GlobalPerformanceStats{}, ctx.Err()
		case res := <-ch:
			if res.Err != nil {
				return GlobalPerformanceStats{}, res.Err
			}
			entry := res.Val.(*globalPerformanceEntry)
			if entry.version == s.performance.version.Load() {
				return entry.stats, nil
			}
		}
	}
	// A busy writer can invalidate every shared load. Return a fresh read
	// snapshot without publishing it when there is no stable cache generation.
	return s.queryGlobalPerformance(ctx)
}

func (s *Store) queryGlobalPerformance(ctx context.Context) (GlobalPerformanceStats, error) {
	var stats GlobalPerformanceStats
	// A single read snapshot keeps the totals consistent. Both counts can use
	// narrow covering indexes without reading the table payload.
	err := s.db.QueryRowContext(ctx, `
SELECT (SELECT count(*) FROM zip_indexes),
       (SELECT count(*) FROM series_thumbnails),
       d.bytes, d.duration_ns, d.samples
FROM (
 SELECT coalesce(sum(bytes),0) AS bytes, coalesce(sum(duration_ns),0) AS duration_ns,
        coalesce(sum(samples),0) AS samples
 FROM book_download_stats
) d`).Scan(&stats.IndexCount, &stats.CoverCount, &stats.DownloadBytes,
		&stats.DownloadDurationNs, &stats.DownloadSamples)
	return stats, err
}

func maxDurationNS(duration time.Duration) int64 {
	if duration <= 0 {
		return 0
	}
	return int64(duration)
}
