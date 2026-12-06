package database

import (
	"context"
	"database/sql"
	"errors"
	"path"
	"slices"
	"strings"

	"github.com/xJogger/fake-komga-115/internal/id"
	"github.com/xJogger/fake-komga-115/internal/natsort"
)

var (
	ErrLibraryScanActive  = errors.New("cancel the active or queued scan before changing the One-Shot rule")
	ErrUnionMemberOneShot = errors.New("联合子库的 One-shot 规则由所属联合库统一管理")
)

type RegroupResult struct {
	Regrouped   bool
	MovedBooks  int
	NeedsRescan bool
}

// matchesOneshotsDirectory follows the scanner's case-insensitive path segment rule.
func matchesOneshotsDirectory(relDir, configuredDir string) bool {
	configuredDir = strings.TrimSpace(configuredDir)
	if configuredDir == "" {
		return false
	}
	relDir = strings.ReplaceAll(relDir, "\\", "/")
	for _, segment := range strings.Split(relDir, "/") {
		if strings.EqualFold(segment, configuredDir) {
			return true
		}
	}
	return false
}

// UpdatePhysicalLibrary saves the administrator's edits in a short transaction and
// refreshes any owning union library outside the config write lock when needed.
func (s *Store) UpdatePhysicalLibrary(ctx context.Context, libraryID string, name *string, enabled, oneShot *bool, oneshotsDirectory *string) (Library, RegroupResult, error) {
	s.unionMu.Lock()
	defer s.unionMu.Unlock()
	mtx, err := s.beginTx(ctx)
	if err != nil {
		return Library{}, RegroupResult{}, err
	}
	defer mtx.Rollback()
	tx := mtx.tx
	lib, err := s.libraryBasic(ctx, tx, libraryID)
	if err != nil {
		return Library{}, RegroupResult{}, err
	}
	if lib.EffectiveProvider() == ProviderUnion {
		return Library{}, RegroupResult{}, ErrInvalidUnionMembers
	}
	if name != nil {
		lib.Name = strings.TrimSpace(*name)
		if lib.Name == "" {
			return Library{}, RegroupResult{}, ErrEmptyName
		}
	}
	visibilityChanged := enabled != nil && lib.Enabled != *enabled
	if enabled != nil {
		lib.Enabled = *enabled
	}
	changed := updateOneShotRule(&lib, oneShot, oneshotsDirectory)
	if changed {
		if lib.UnionParentID != "" {
			return Library{}, RegroupResult{}, ErrUnionMemberOneShot
		}
		if err := checkRegroupScans(ctx, tx, []string{lib.ID}); err != nil {
			return Library{}, RegroupResult{}, err
		}
	}
	if _, err := tx.ExecContext(ctx, `
UPDATE libraries SET name=?,enabled=?,one_shot=?,oneshots_directory=?,updated_at=? WHERE id=?`,
		lib.Name, lib.Enabled, lib.OneShot, lib.OneshotsDirectory, nowText(), lib.ID); err != nil {
		return Library{}, RegroupResult{}, err
	}
	var result RegroupResult
	if changed {
		result, err = regroupLibraryOneShotTx(ctx, tx, lib)
		if err != nil {
			return Library{}, RegroupResult{}, err
		}
	}
	if err := mtx.Commit(); err != nil {
		return Library{}, RegroupResult{}, err
	}
	if visibilityChanged && lib.UnionParentID != "" {
		if _, err := s.refreshUnionLibrary(ctx, lib.UnionParentID, nil); err != nil {
			return Library{}, RegroupResult{}, err
		}
	}
	if result.Regrouped {
		s.invalidateArchiveIndexStats()
		s.wakeSearchFTSWorker()
	}
	lib, err = s.Library(ctx, lib.ID)
	return lib, result, err
}

func updateOneShotRule(lib *Library, oneShot *bool, directory *string) bool {
	oldMode, oldDir := lib.OneShot, lib.OneshotsDirectory
	if oneShot != nil {
		lib.OneShot = *oneShot
	}
	if directory != nil {
		lib.OneshotsDirectory = strings.TrimSpace(*directory)
	}
	return lib.OneShot != oldMode || lib.OneshotsDirectory != oldDir
}

func checkRegroupScans(ctx context.Context, tx *sql.Tx, libraryIDs []string) error {
	for _, chunk := range chunkStrings(libraryIDs, sqlInChunkSize) {
		args := make([]any, len(chunk))
		for i, id := range chunk {
			args[i] = id
		}
		var active bool
		if err := tx.QueryRowContext(ctx, `
SELECT EXISTS(SELECT 1 FROM scan_runs WHERE status IN ('queued','running') AND library_id IN `+
			Placeholders(len(args))+`)`, args...).Scan(&active); err != nil {
			return err
		}
		if active {
			return ErrLibraryScanActive
		}
	}
	return nil
}

func regroupMissingParents(ctx context.Context, tx *sql.Tx, libraryIDs []string) (bool, error) {
	for _, chunk := range chunkStrings(libraryIDs, sqlInChunkSize) {
		args := make([]any, len(chunk))
		for i, id := range chunk {
			args[i] = id
		}
		var missing bool
		if err := tx.QueryRowContext(ctx, `
SELECT EXISTS(SELECT 1 FROM books WHERE parent_cid='' AND library_id IN `+
			Placeholders(len(args))+`)`, args...).Scan(&missing); err != nil || missing {
			return missing, err
		}
	}
	return false, nil
}

// RegroupLibraryOneShot recomputes series membership from the stored physical catalog.
func (s *Store) RegroupLibraryOneShot(ctx context.Context, libraryID string) (RegroupResult, error) {
	s.unionMu.Lock()
	defer s.unionMu.Unlock()
	mtx, err := s.beginTx(ctx)
	if err != nil {
		return RegroupResult{}, err
	}
	defer mtx.Rollback()
	tx := mtx.tx
	lib, err := s.libraryBasic(ctx, tx, libraryID)
	if err != nil {
		return RegroupResult{}, err
	}
	if lib.EffectiveProvider() == ProviderUnion {
		return RegroupResult{}, ErrInvalidUnionMembers
	}
	if err := checkRegroupScans(ctx, tx, []string{lib.ID}); err != nil {
		return RegroupResult{}, err
	}
	result, err := regroupLibraryOneShotTx(ctx, tx, lib)
	if err != nil {
		return RegroupResult{}, err
	}
	if err := mtx.Commit(); err != nil {
		return RegroupResult{}, err
	}
	if result.Regrouped {
		s.invalidateArchiveIndexStats()
		s.wakeSearchFTSWorker()
	}
	return result, nil
}

type regroupBook struct {
	id, fileID, name string
}

type regroupSeries struct {
	id, cid, name, relativePath string
	oneShot                     bool
	modified                    sql.NullString
	books                       []regroupBook
}

func regroupLibraryOneShotTx(ctx context.Context, tx *sql.Tx, lib Library) (RegroupResult, error) {
	rows, err := tx.QueryContext(ctx, `
SELECT b.id,b.file_id,b.parent_cid,b.name,b.file_modified_at,s.relative_path,s.one_shot
FROM books b JOIN series s ON s.id=b.series_id WHERE b.library_id=?`, lib.ID)
	if err != nil {
		return RegroupResult{}, err
	}
	defer rows.Close()

	groups := make(map[string]*regroupSeries)
	for rows.Next() {
		var book regroupBook
		var parentCID, dirPath string
		var wasOneShot bool
		var modified sql.NullString
		if err := rows.Scan(&book.id, &book.fileID, &parentCID, &book.name, &modified, &dirPath, &wasOneShot); err != nil {
			return RegroupResult{}, err
		}
		if parentCID == "" {
			return RegroupResult{NeedsRescan: true}, nil
		}
		if wasOneShot {
			// The scanner joins the raw filename with a slash. A literal
			// backslash in the filename is not part of the directory.
			if parent, ok := strings.CutSuffix(dirPath, "/"+book.name); ok {
				dirPath = parent
			} else {
				dirPath = path.Dir(dirPath)
			}
			if dirPath == "." || dirPath == "" {
				dirPath = lib.Name
			}
		}
		_, relDir, _ := strings.Cut(dirPath, "/")
		oneShot := lib.OneShot || matchesOneshotsDirectory(relDir, lib.OneshotsDirectory)
		groupID := id.Series(lib.ID, parentCID)
		if oneShot {
			groupID = id.OneShotSeries(lib.ID, book.fileID)
		}
		group := groups[groupID]
		if group == nil {
			group = &regroupSeries{groupID, parentCID, path.Base(dirPath), dirPath, oneShot, modified, nil}
			if oneShot {
				group.cid = id.OneShotCID(book.fileID)
				group.name = StripArchiveExt(book.name)
				group.relativePath = path.Join(dirPath, book.name)
			}
			groups[groupID] = group
		}
		if !oneShot && dirPath < group.relativePath {
			group.relativePath, group.name = dirPath, path.Base(dirPath)
		}
		if modified.Valid && (!group.modified.Valid || modified.String > group.modified.String) {
			group.modified = modified
		}
		group.books = append(group.books, book)
	}
	if err := rows.Err(); err != nil {
		return RegroupResult{}, err
	}
	if len(groups) == 0 {
		return RegroupResult{}, nil
	}

	if _, err := tx.ExecContext(ctx, `
UPDATE shelf_revision SET bulk_mode=1 WHERE id=1;
CREATE TEMP TABLE regroup_books(book_id TEXT PRIMARY KEY, series_id TEXT NOT NULL, number_sort REAL NOT NULL) WITHOUT ROWID;
CREATE INDEX temp.regroup_books_series_idx ON regroup_books(series_id);
CREATE TEMP TABLE scan_series_successors(old_id TEXT PRIMARY KEY,new_id TEXT NOT NULL) WITHOUT ROWID;`); err != nil {
		return RegroupResult{}, err
	}
	if err := stageRegroupTx(ctx, tx, lib.ID, groups); err != nil {
		return RegroupResult{}, err
	}
	if err := createReassignedBooksTable(ctx, tx); err != nil {
		return RegroupResult{}, err
	}
	result, err := tx.ExecContext(ctx, `
INSERT INTO scan_reassigned_books
SELECT b.id,b.series_id,t.series_id,b.parent_cid
FROM regroup_books t JOIN books b ON b.id=t.book_id
WHERE b.series_id<>t.series_id`)
	if err != nil {
		return RegroupResult{}, err
	}
	moved, err := result.RowsAffected()
	if err != nil {
		return RegroupResult{}, err
	}
	if moved > 0 {
		if _, err := tx.ExecContext(ctx, `
INSERT INTO scan_series_successors
SELECT m.old_series_id,min(m.new_series_id)
FROM scan_reassigned_books m
WHERE NOT EXISTS (SELECT 1 FROM regroup_books t WHERE t.series_id=m.old_series_id)
GROUP BY m.old_series_id HAVING min(m.new_series_id)=max(m.new_series_id);
WITH ambiguous AS MATERIALIZED (
 SELECT t.series_id FROM regroup_books t JOIN books b ON b.id=t.book_id
 GROUP BY t.series_id HAVING min(b.series_id)<>max(b.series_id)
)
DELETE FROM scan_series_successors WHERE new_id IN (SELECT series_id FROM ambiguous);`); err != nil {
			return RegroupResult{}, err
		}
		if err := copySeriesState(ctx, tx); err != nil {
			return RegroupResult{}, err
		}
		if err := moveReassignedBookState(ctx, tx); err != nil {
			return RegroupResult{}, err
		}
	}

	if _, err := tx.ExecContext(ctx, `
UPDATE books AS b SET series_id=t.series_id,number_sort=t.number_sort,updated_at=?
FROM regroup_books t WHERE b.id=t.book_id
  AND (b.series_id,b.number_sort) IS NOT (t.series_id,t.number_sort)`, nowText()); err != nil {
		return RegroupResult{}, err
	}
	if _, err := tx.ExecContext(ctx, `
DELETE FROM series WHERE library_id=?
  AND NOT EXISTS (SELECT 1 FROM regroup_books t WHERE t.series_id=series.id)
  AND NOT EXISTS (SELECT 1 FROM books b WHERE b.series_id=series.id)`, lib.ID); err != nil {
		return RegroupResult{}, err
	}
	if _, err := tx.ExecContext(ctx, `
WITH rollups AS (
 SELECT t.series_id,count(*) AS n,MAX(NULLIF(b.file_modified_at,'')) AS modified,MAX(NULLIF(b.file_created_at,'')) AS created
 FROM regroup_books t JOIN books b ON b.id=t.book_id GROUP BY t.series_id
)
UPDATE series AS s
SET books_count=r.n,latest_book_modified_at=r.modified,latest_book_created_at=r.created,
    sort_modified_at=COALESCE(r.modified,NULLIF(s.file_modified_at,''),s.updated_at),
    sort_created_at=COALESCE(r.created,s.created_at)
FROM rollups r WHERE s.id=r.series_id AND (
 (s.books_count,s.latest_book_modified_at,s.latest_book_created_at,s.sort_modified_at,s.sort_created_at)
 IS NOT (r.n,r.modified,r.created,COALESCE(r.modified,NULLIF(s.file_modified_at,''),s.updated_at),COALESCE(r.created,s.created_at))
)`); err != nil {
		return RegroupResult{}, err
	}
	if _, err := tx.ExecContext(ctx, `
DROP TABLE temp.regroup_books;
DROP TABLE temp.scan_reassigned_books;
DROP TABLE temp.scan_series_successors;`); err != nil {
		return RegroupResult{}, err
	}
	if _, err := tx.ExecContext(ctx, `
UPDATE shelf_revision SET bulk_mode=0,catalog=catalog+1,progress=progress+? WHERE id=1`, boolInt(moved > 0)); err != nil {
		return RegroupResult{}, err
	}
	return RegroupResult{Regrouped: true, MovedBooks: int(moved)}, nil
}

func stageRegroupTx(ctx context.Context, tx *sql.Tx, libraryID string, groups map[string]*regroupSeries) error {
	now := nowText()
	seriesStmt, err := tx.PrepareContext(ctx, `
INSERT INTO series(id,library_id,cid,name,relative_path,one_shot,file_modified_at,created_at,updated_at,seen_scan_id)
VALUES(?,?,?,?,?,?,?,?,?,'regroup')
ON CONFLICT(id) DO UPDATE SET
 name=excluded.name,relative_path=excluded.relative_path,one_shot=excluded.one_shot,
 file_modified_at=CASE WHEN excluded.one_shot THEN excluded.file_modified_at ELSE series.file_modified_at END,
 updated_at=excluded.updated_at
WHERE (series.name,series.relative_path,series.one_shot) IS NOT (excluded.name,excluded.relative_path,excluded.one_shot)
 OR (excluded.one_shot AND series.file_modified_at IS NOT excluded.file_modified_at)`)
	if err != nil {
		return err
	}
	defer seriesStmt.Close()
	bookStmt, err := tx.PrepareContext(ctx, `INSERT INTO regroup_books(book_id,series_id,number_sort) VALUES(?,?,?)`)
	if err != nil {
		return err
	}
	defer bookStmt.Close()
	for _, group := range groups {
		if _, err := seriesStmt.ExecContext(ctx, group.id, libraryID, group.cid, group.name, group.relativePath,
			group.oneShot, group.modified, now, now); err != nil {
			return err
		}
		slices.SortFunc(group.books, func(a, b regroupBook) int {
			if natsort.Less(a.name, b.name) {
				return -1
			}
			if natsort.Less(b.name, a.name) {
				return 1
			}
			return strings.Compare(a.fileID, b.fileID)
		})
		for i, book := range group.books {
			if _, err := bookStmt.ExecContext(ctx, book.id, group.id, i+1); err != nil {
				return err
			}
		}
	}
	return nil
}
