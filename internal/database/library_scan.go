package database

import (
	"context"
	"database/sql"
	"errors"
	"path"
	"strings"
)

// CommitLibraryScan publishes a complete staged directory listing atomically.
func (s *Store) CommitLibraryScan(ctx context.Context, libraryID, runID string) error {
	mtx, err := s.beginTx(ctx)
	if err != nil {
		return err
	}
	defer mtx.Rollback()
	tx := mtx.tx

	var launched, oneShot bool
	var oneshotsDirectory string
	if err := tx.QueryRowContext(ctx, `
SELECT r.started_at IS NOT NULL,l.one_shot,l.oneshots_directory FROM scan_runs r JOIN libraries l ON l.id=r.library_id
WHERE r.id=? AND l.id=? AND r.status='running' AND r.cancel_requested=0 AND l.enabled=1`,
		runID, libraryID).Scan(&launched, &oneShot, &oneshotsDirectory); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return context.Canceled
		}
		return err
	}

	// The scanner may snapshot its settings immediately before its queued
	// row gets inserted. Verify the shape of runs launched by the scanner.
	if launched {
		if err := validateStagedOneShotRule(ctx, tx, runID, oneShot, oneshotsDirectory); err != nil {
			return err
		}
	}

	if _, err := tx.ExecContext(ctx, `UPDATE shelf_revision SET bulk_mode=1 WHERE id=1`); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `
INSERT INTO series(id,library_id,cid,name,relative_path,one_shot,file_modified_at,created_at,updated_at,seen_scan_id)
SELECT id,library_id,cid,name,relative_path,one_shot,file_modified_at,created_at,updated_at,run_id
FROM scan_series_staging WHERE run_id=?
ON CONFLICT(id) DO UPDATE SET
 name=excluded.name,relative_path=excluded.relative_path,one_shot=excluded.one_shot,
 file_modified_at=excluded.file_modified_at,updated_at=excluded.updated_at,seen_scan_id=excluded.seen_scan_id
WHERE (series.name,series.relative_path,series.one_shot,series.file_modified_at)
   IS NOT (excluded.name,excluded.relative_path,excluded.one_shot,excluded.file_modified_at)`, runID); err != nil {
		return err
	}

	reassigned, err := preserveReassignedBookState(ctx, tx, runID)
	if err != nil {
		return err
	}
	// Scan order supplies the base value. Metadata writes own number_sort_override.
	if _, err := tx.ExecContext(ctx, `
INSERT INTO books(id,series_id,library_id,file_id,parent_cid,name,size,pick_code,sha1,
 file_created_at,file_modified_at,number_sort,created_at,updated_at,seen_scan_id)
SELECT id,series_id,library_id,file_id,parent_cid,name,size,pick_code,sha1,
 file_created_at,file_modified_at,number_sort,created_at,updated_at,run_id
FROM scan_books_staging WHERE run_id=?
ON CONFLICT(library_id,file_id) DO UPDATE SET
 series_id=excluded.series_id,parent_cid=excluded.parent_cid,name=excluded.name,size=excluded.size,
 pick_code=excluded.pick_code,sha1=excluded.sha1,file_created_at=excluded.file_created_at,
 file_modified_at=excluded.file_modified_at,number_sort=excluded.number_sort,updated_at=excluded.updated_at,
 seen_scan_id=excluded.seen_scan_id
WHERE (books.series_id,books.parent_cid,books.name,books.size,books.pick_code,books.sha1,
       books.file_created_at,books.file_modified_at,books.number_sort)
   IS NOT (excluded.series_id,excluded.parent_cid,excluded.name,excluded.size,excluded.pick_code,excluded.sha1,
           excluded.file_created_at,excluded.file_modified_at,excluded.number_sort)`, runID); err != nil {
		return err
	}
	cleanup := s.importedCoverCleanup()
	var coverRefs []string
	if cleanup != nil {
		coverRefs, err = queryImportedCoverRefs(ctx, tx, `
SELECT c.cover_ref FROM books b JOIN book_cover_candidates c ON c.book_id=b.id
WHERE c.cover_kind='imported_file' AND b.library_id=?
 AND NOT EXISTS (SELECT 1 FROM scan_books_staging t WHERE t.run_id=? AND t.library_id=b.library_id AND t.file_id=b.file_id)
UNION
SELECT c.cover_ref FROM series s JOIN series_cover_candidates c ON c.series_id=s.id
WHERE c.cover_kind='imported_file' AND s.library_id=?
 AND NOT EXISTS (SELECT 1 FROM scan_series_staging t WHERE t.run_id=? AND t.id=s.id)
 AND NOT EXISTS (SELECT 1 FROM books b JOIN scan_books_staging t ON t.file_id=b.file_id AND t.library_id=b.library_id
                 WHERE t.run_id=? AND b.series_id=s.id)`, libraryID, runID, libraryID, runID, runID)
		if err != nil {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx, `
DELETE FROM books WHERE library_id=?
 AND NOT EXISTS (SELECT 1 FROM scan_books_staging t WHERE t.run_id=? AND t.library_id=books.library_id AND t.file_id=books.file_id)`,
		libraryID, runID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `
DELETE FROM series WHERE library_id=?
 AND NOT EXISTS (SELECT 1 FROM scan_series_staging t WHERE t.run_id=? AND t.id=series.id)
 AND NOT EXISTS (SELECT 1 FROM books b WHERE b.series_id=series.id)`,
		libraryID, runID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `
WITH rollups AS (
 SELECT series_id,count(*) AS n,MAX(NULLIF(file_modified_at,'')) AS modified,MAX(NULLIF(file_created_at,'')) AS created
 FROM scan_books_staging WHERE run_id=? GROUP BY series_id
)
UPDATE series AS s
SET books_count=r.n,latest_book_modified_at=r.modified,latest_book_created_at=r.created,
    sort_modified_at=COALESCE(r.modified,NULLIF(s.file_modified_at,''),s.updated_at),
    sort_created_at=COALESCE(r.created,s.created_at)
FROM rollups r WHERE s.id=r.series_id AND (
 (s.books_count,s.latest_book_modified_at,s.latest_book_created_at,s.sort_modified_at,s.sort_created_at)
 IS NOT (r.n,r.modified,r.created,COALESCE(r.modified,NULLIF(s.file_modified_at,''),s.updated_at),COALESCE(r.created,s.created_at))
)`, runID); err != nil {
		return err
	}
	for _, table := range []string{"scan_books_staging", "scan_series_staging"} {
		if _, err := tx.ExecContext(ctx, `DELETE FROM `+table+` WHERE run_id=?`, runID); err != nil {
			return err
		}
	}
	// Bulk mode suppresses shelf triggers while the catalog and progress are moved.
	if _, err := tx.ExecContext(ctx, `
UPDATE shelf_revision SET bulk_mode=0,catalog=catalog+1,progress=progress+? WHERE id=1`, boolInt(reassigned)); err != nil {
		return err
	}
	if err := mtx.Commit(); err != nil {
		return err
	}
	s.invalidateArchiveIndexStats()
	s.wakeSearchFTSWorker()
	if len(coverRefs) > 0 {
		cleanup(ctx, coverRefs)
	}
	return nil
}

func validateStagedOneShotRule(ctx context.Context, tx *sql.Tx, runID string, oneShot bool, directory string) error {
	const staleRule = "One-Shot rule changed while the scan was being queued"
	if oneShot || strings.TrimSpace(directory) == "" {
		var mismatch bool
		err := tx.QueryRowContext(ctx, `
SELECT EXISTS(SELECT 1 FROM scan_series_staging WHERE run_id=? AND one_shot<>?)`, runID, oneShot).Scan(&mismatch)
		if err != nil {
			return err
		}
		if mismatch {
			return errors.New(staleRule)
		}
		return nil
	}
	rows, err := tx.QueryContext(ctx, `SELECT relative_path,one_shot FROM scan_series_staging WHERE run_id=?`, runID)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var dirPath string
		var stagedOneShot bool
		if err := rows.Scan(&dirPath, &stagedOneShot); err != nil {
			return err
		}
		if stagedOneShot {
			dirPath = path.Dir(dirPath)
		}
		_, relDir, _ := strings.Cut(dirPath, "/")
		if stagedOneShot != matchesOneshotsDirectory(relDir, directory) {
			return errors.New(staleRule)
		}
	}
	return rows.Err()
}

func preserveReassignedBookState(ctx context.Context, tx *sql.Tx, runID string) (bool, error) {
	if err := createReassignedBooksTable(ctx, tx); err != nil {
		return false, err
	}
	result, err := tx.ExecContext(ctx, `
INSERT INTO scan_reassigned_books
SELECT b.id,b.series_id,t.series_id,t.parent_cid
FROM scan_books_staging t JOIN books b ON b.library_id=t.library_id AND b.file_id=t.file_id
WHERE t.run_id=? AND b.series_id<>t.series_id`, runID)
	if err != nil {
		return false, err
	}
	moves, err := result.RowsAffected()
	if err != nil {
		return false, err
	}
	if moves > 0 {
		if err := carrySeriesScanState(ctx, tx, runID); err != nil {
			return false, err
		}
		if err := moveReassignedBookState(ctx, tx); err != nil {
			return false, err
		}
	}
	_, err = tx.ExecContext(ctx, `DROP TABLE temp.scan_reassigned_books`)
	return moves > 0, err
}

func createReassignedBooksTable(ctx context.Context, tx *sql.Tx) error {
	// Keep the old and new memberships available before upserting the books.
	_, err := tx.ExecContext(ctx, `
CREATE TEMP TABLE scan_reassigned_books(
 book_id TEXT PRIMARY KEY,
 old_series_id TEXT NOT NULL,
 new_series_id TEXT NOT NULL,
 new_parent_cid TEXT NOT NULL
) WITHOUT ROWID`)
	return err
}

func moveReassignedBookState(ctx context.Context, tx *sql.Tx) error {
	for _, table := range []string{"book_read_progress", "book_read_progress_tombstones", "book_page_progress", "book_download_stats"} {
		if _, err := tx.ExecContext(ctx, `
UPDATE `+table+` AS p SET series_id=m.new_series_id FROM scan_reassigned_books m
WHERE p.book_id=m.book_id`); err != nil {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx, `
UPDATE archive_password_bindings AS p
SET series_id=m.new_series_id,parent_cid=m.new_parent_cid
FROM scan_reassigned_books m
WHERE p.book_id=m.book_id`); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `
UPDATE maintenance_runs AS run SET series_id=m.new_series_id
FROM scan_reassigned_books m WHERE run.book_id=m.book_id`); err != nil {
		return err
	}
	// Even ambiguous splits or merges must carry the old NSFW classification.
	_, err := tx.ExecContext(ctx, `
INSERT INTO series_metadata(series_id,reading_direction,is_nsfw,updated_at)
SELECT DISTINCT m.new_series_id,'',1,?
FROM scan_reassigned_books m JOIN series_metadata old ON old.series_id=m.old_series_id
WHERE old.is_nsfw=1
ON CONFLICT(series_id) DO UPDATE SET is_nsfw=1,updated_at=excluded.updated_at
WHERE series_metadata.nsfw_lock=0 AND series_metadata.is_nsfw=0`, nowText())
	return err
}

func carrySeriesScanState(ctx context.Context, tx *sql.Tx, runID string) error {
	if _, err := tx.ExecContext(ctx, `
CREATE TEMP TABLE scan_series_successors(old_id TEXT PRIMARY KEY,new_id TEXT NOT NULL) WITHOUT ROWID`); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `
INSERT INTO scan_series_successors
SELECT m.old_series_id,min(m.new_series_id)
FROM scan_reassigned_books m
WHERE NOT EXISTS (SELECT 1 FROM scan_series_staging t WHERE t.run_id=? AND t.id=m.old_series_id)
GROUP BY m.old_series_id
HAVING min(m.new_series_id)=max(m.new_series_id)`, runID); err != nil {
		return err
	}
	// A target has an unambiguous predecessor only when all its surviving old
	// books came from that predecessor. Ignore newly discovered books here.
	if _, err := tx.ExecContext(ctx, `
WITH ambiguous AS MATERIALIZED (
 SELECT t.series_id
 FROM scan_books_staging t
 JOIN books b ON b.library_id=t.library_id AND b.file_id=t.file_id
 WHERE t.run_id=?
 GROUP BY t.series_id
 HAVING min(b.series_id)<>max(b.series_id)
)
DELETE FROM scan_series_successors WHERE new_id IN (SELECT series_id FROM ambiguous)`, runID); err != nil {
		return err
	}
	if err := copySeriesState(ctx, tx); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `DROP TABLE temp.scan_series_successors`)
	return err
}

// copySeriesState carries the state of unambiguous successors listed in
// the transaction's scan_series_successors table.
func copySeriesState(ctx context.Context, tx *sql.Tx) error {
	if _, err := tx.ExecContext(ctx, `
UPDATE series AS target SET one_shot_override=1
FROM scan_series_successors m JOIN series old ON old.id=m.old_id
WHERE target.id=m.new_id AND old.one_shot_override=1 AND target.one_shot_override=0;

UPDATE bangumi_tracker_records AS tracker SET series_id=m.new_id
FROM scan_series_successors m WHERE tracker.series_id=m.old_id;

UPDATE maintenance_runs AS run
SET series_id=m.new_id,target_id=CASE WHEN run.target_type='series' THEN m.new_id ELSE run.target_id END
FROM scan_series_successors m WHERE run.series_id=m.old_id AND run.book_id IS NULL;`); err != nil {
		return err
	}
	for _, pair := range []struct{ table, fields string }{
		{"series_genres", "genre"}, {"series_tags", "tag"}, {"series_authors", "name,role"},
	} {
		if _, err := tx.ExecContext(ctx, `
INSERT OR IGNORE INTO `+pair.table+`(series_id,`+pair.fields+`)
SELECT next.new_id,`+pair.fields+`
FROM scan_series_successors next JOIN `+pair.table+` old ON old.series_id=next.old_id
WHERE NOT EXISTS (SELECT 1 FROM series_metadata sm WHERE sm.series_id=next.new_id)`); err != nil {
			return err
		}
	}
	_, fields, _ := strings.Cut(seriesMetadataColumns, ",")
	if _, err := tx.ExecContext(ctx, `
INSERT INTO series_metadata(series_id,`+fields+`)
SELECT next.new_id,`+fields+`
FROM scan_series_successors next JOIN series_metadata sm ON sm.series_id=next.old_id
WHERE true ON CONFLICT(series_id) DO NOTHING`); err != nil {
		return err
	}
	for _, pair := range []struct{ table, fields string }{
		{"series_source_bindings", "source_id,entry_id,match_origin,confidence,source_generation,updated_at"},
		{"series_cover_candidates", "source_id,entry_id,cover_kind,cover_ref,is_nsfw,nsfw_known,rank_order,source_generation,updated_at"},
	} {
		if _, err := tx.ExecContext(ctx, `
INSERT OR IGNORE INTO `+pair.table+`(series_id,`+pair.fields+`)
SELECT next.new_id,`+pair.fields+`
FROM scan_series_successors next JOIN `+pair.table+` old ON old.series_id=next.old_id`); err != nil {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx, `
INSERT INTO collection_series(collection_id,series_id,position)
SELECT cs.collection_id,next.new_id,cs.position
FROM scan_series_successors next JOIN collection_series cs ON cs.series_id=next.old_id
WHERE true ON CONFLICT(collection_id,series_id) DO NOTHING`); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `
INSERT OR IGNORE INTO series_thumbnails(
 series_id,source_book_id,source_version,path,media_type,width,height,size,generation_duration_ns,created_at,updated_at
)
SELECT next.new_id,st.source_book_id,st.source_version,st.path,st.media_type,st.width,st.height,st.size,st.generation_duration_ns,st.created_at,st.updated_at
FROM scan_series_successors next JOIN series_thumbnails st ON st.series_id=next.old_id`); err != nil {
		return err
	}
	return nil
}
