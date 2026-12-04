package database

import (
	"container/list"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sync/singleflight"
)

type shelfRevision struct {
	catalog, progress int64
	bulk              bool
}

type shelfCacheEntry struct {
	revision shelfRevision
	value    any
}

const (
	groupedShelfMaxBytes = 32 << 20
	groupedShelfMaxItems = 32
)

type groupedShelfEntry struct {
	key      string
	revision shelfRevision
	ids      []string
	bytes    int64
}

// groupedShelfCache is protected by shelfCache.mu. Callers treat IDs as immutable.
type groupedShelfCache struct {
	items map[string]*list.Element
	order list.List
	bytes int64
}

func (c *groupedShelfCache) get(key string, revision shelfRevision) ([]string, bool) {
	if element := c.items[key]; element != nil {
		entry := element.Value.(groupedShelfEntry)
		if entry.revision == revision {
			c.order.MoveToFront(element)
			return entry.ids, true
		}
	}
	return nil, false
}

func (c *groupedShelfCache) remove(element *list.Element) {
	entry := c.order.Remove(element).(groupedShelfEntry)
	delete(c.items, entry.key)
	c.bytes -= entry.bytes
}

func (c *groupedShelfCache) put(key string, revision shelfRevision, ids []string) {
	entry := groupedShelfEntry{key: key, revision: revision, ids: ids}
	entry.bytes = int64(unsafe.Sizeof(entry)+unsafe.Sizeof(list.Element{})+unsafe.Sizeof(key)+unsafe.Sizeof((*list.Element)(nil))) +
		int64(len(key)) + int64(cap(ids))*int64(unsafe.Sizeof(""))
	for _, id := range ids {
		entry.bytes += int64(len(id))
	}
	if entry.bytes > groupedShelfMaxBytes {
		return
	}
	if old := c.items[key]; old != nil {
		if old.Value.(groupedShelfEntry).revision.catalog > revision.catalog {
			return
		}
		c.remove(old)
	}
	for c.order.Len() >= groupedShelfMaxItems || c.bytes+entry.bytes > groupedShelfMaxBytes {
		c.remove(c.order.Back())
	}
	if c.items == nil {
		c.items = make(map[string]*list.Element)
	}
	c.items[key] = c.order.PushFront(entry)
	c.bytes += entry.bytes
}

type shelfCache struct {
	mu      sync.Mutex
	items   map[string]shelfCacheEntry
	grouped groupedShelfCache
	load    singleflight.Group
}

func ensureShelfRevisionTable(db *sql.DB) error {
	if _, err := db.Exec(`
CREATE TABLE IF NOT EXISTS shelf_revision (
  id INTEGER PRIMARY KEY CHECK(id=1),
  catalog INTEGER NOT NULL,
  progress INTEGER NOT NULL,
  bulk_mode INTEGER NOT NULL DEFAULT 0
);`); err != nil {
		return err
	}
	if err := addColumnIfMissing(db, "shelf_revision", "bulk_mode", "INTEGER NOT NULL DEFAULT 0"); err != nil {
		return err
	}
	if _, err := db.Exec(`
INSERT OR IGNORE INTO shelf_revision(id,catalog,progress,bulk_mode) VALUES(1,0,0,0);
UPDATE shelf_revision SET bulk_mode=0 WHERE id=1;`); err != nil {
		return err
	}
	return nil
}

func createShelfRevisions(db *sql.DB) error {
	if err := ensureShelfRevisionTable(db); err != nil {
		return err
	}
	needsRecreate := !triggerHasBulkGuard(db, "fk115_shelf_books_insert")
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	targets := []struct {
		table, revision, update, condition string
	}{
		{"libraries", "catalog", " OF enabled,name,provider_type,one_shot", ""},
		{"union_layers", "catalog", "", ""},
		{"series", "catalog", "", ""},
		{"books", "catalog", "", ""},
		{"book_metadata", "catalog", "", ""},
		{"series_metadata", "catalog", "", ""},
		{"series_tags", "catalog", "", ""},
		{"series_genres", "catalog", "", ""},
		{"series_authors", "catalog", "", ""},
		{"book_read_progress", "progress", "", ""},
		{"book_read_progress_tombstones", "progress", "", ""},
		{"zip_indexes", "progress", " OF page_count", ""},
		{"settings", "catalog", " OF value", "show_nsfw"},
	}
	for _, t := range targets {
		for _, op := range []string{"INSERT", "UPDATE", "DELETE"} {
			trigName := fmt.Sprintf("fk115_shelf_%s_%s", t.table, strings.ToLower(op))
			suffix := ""
			if op == "UPDATE" {
				suffix = t.update
			}
			cond := " WHEN (SELECT bulk_mode FROM shelf_revision WHERE id=1)=0"
			if t.condition != "" {
				record := "NEW"
				if op == "DELETE" {
					record = "OLD"
				}
				cond += fmt.Sprintf(" AND %s.key='%s'", record, t.condition)
			}
			projectionCondition := shelfProjectionCondition(t.table, op)
			rebuild := needsRecreate
			if !rebuild && projectionCondition != "" {
				var definition string
				err := tx.QueryRow("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?", trigName).Scan(&definition)
				if err != nil && err != sql.ErrNoRows {
					return err
				}
				rebuild = err == nil && !strings.Contains(definition, projectionCondition)
			}
			if rebuild {
				if _, err := tx.Exec("DROP TRIGGER IF EXISTS " + trigName); err != nil {
					return err
				}
			}
			if _, err := tx.Exec(fmt.Sprintf(
				"CREATE TRIGGER IF NOT EXISTS %s AFTER %s%s ON %s%s BEGIN UPDATE shelf_revision SET %s=%s+1 WHERE id=1; END",
				trigName, op, suffix, t.table, cond+projectionCondition, t.revision, t.revision)); err != nil {
				return err
			}
		}
	}
	if _, err := tx.Exec(userShowNSFWShelfRevisionTrigger); err != nil {
		return err
	}
	return tx.Commit()
}

const shelfSeriesMetadataColumns = "bgm_subject_id,ext_source_id,ext_entry_id,ext_cover_url,ext_cover_path," +
	"scrape_status,scrape_confidence,cover_source,bgm_cover_url,bgm_cover_path,bgm_score,bgm_rank,status,status_lock," +
	"title,title_lock,title_sort,title_sort_lock,summary,summary_lock,reading_direction,reading_direction_lock," +
	"publisher,publisher_lock,age_rating,age_rating_lock,language,language_lock,total_book_count,total_book_count_lock," +
	"release_date,release_date_lock,genres_json,genres_lock,tags_json,tags_lock,authors_json,authors_lock," +
	"alternate_titles_json,alternate_titles_lock,links_json,links_lock,sharing_labels_json,sharing_labels_lock,is_nsfw,nsfw_lock"
const shelfBookMetadataColumns = "title,summary,number,release_date,isbn,authors_json,tags_json,links_json," +
	"title_lock,summary_lock,number_lock,number_sort_lock,release_date_lock,isbn_lock,authors_lock,tags_lock,links_lock," +
	"bgm_subject_id,bgm_cover_url,bgm_cover_path,bgm_is_nsfw,ext_source_id,ext_entry_id,ext_cover_url,ext_cover_path," +
	"custom_cover_path,custom_cover_url,cover_source,series_group,story_arc,story_arc_number,explicit_empty"
const shelfBookMetadataDefaults = "('','','','','','[]','[]','[]',0,0,0,0,0,0,0,0,0,0,'','',0,'','','','','','','auto','','','',0)"

func shelfProjectionCondition(table, op string) string {
	switch table {
	case "books":
		if op == "UPDATE" {
			return " AND " + metadataTupleDiff("OLD", "NEW", "series_id,library_id,file_id,parent_cid,name,size,pick_code,sha1,"+
				"file_created_at,file_modified_at,effective_number_sort,created_at,updated_at")
		}
	case "series_metadata":
		if op == "UPDATE" {
			return " AND " + metadataTupleDiff("OLD", "NEW", shelfSeriesMetadataColumns)
		}
	case "book_metadata":
		if op == "UPDATE" {
			return " AND " + metadataTupleDiff("OLD", "NEW", shelfBookMetadataColumns)
		}
		row := "NEW"
		if op == "DELETE" {
			row = "OLD"
		}
		return " AND (" + row + "." + strings.ReplaceAll(shelfBookMetadataColumns, ",", ","+row+".") +
			") IS NOT " + shelfBookMetadataDefaults
	}
	return ""
}

func (s *Store) shelfRevision(ctx context.Context, includesProgress bool) (shelfRevision, error) {
	var r shelfRevision
	err := s.db.QueryRowContext(ctx, "SELECT catalog,progress,bulk_mode<>0 FROM shelf_revision WHERE id=1").
		Scan(&r.catalog, &r.progress, &r.bulk)
	if !includesProgress {
		r.progress = 0
	}
	return r, err
}

// Result storage is bounded and process-local. Revisions are written in the
// same transaction as data, including writes by scanner and Agent endpoints.
func shelfCached[T any](ctx context.Context, s *Store, key string, progress bool, fn func(context.Context) (T, error)) (T, error) {
	visKey := s.VisibilityCacheKey(ctx)
	if progress {
		key = key + "|u=" + UserIDFromContext(ctx) + "|v=" + visKey
	} else {
		key = key + "|v=" + visKey
	}
	return shelfCachedByKey(ctx, s, key, progress, fn)
}

func shelfCachedByKey[T any](ctx context.Context, s *Store, key string, progress bool, fn func(context.Context) (T, error)) (T, error) {
	return loadShelfCached(ctx, s, key, progress, fn, func(rev shelfRevision) (T, bool) {
		if hit, ok := s.shelf.items[key]; ok && hit.revision == rev {
			return hit.value.(T), true
		}
		var zero T
		return zero, false
	}, func(rev shelfRevision, val T) {
		s.shelf.putItem(key, rev, val)
	})
}

// The caller holds the shelf cache lock.
func (c *shelfCache) putItem(key string, rev shelfRevision, value any) {
	if len(c.items) >= 192 {
		clear(c.items)
	}
	if c.items == nil {
		c.items = make(map[string]shelfCacheEntry)
	}
	c.items[key] = shelfCacheEntry{rev, value}
}

func loadShelfCached[T any](ctx context.Context, s *Store, key string, progress bool, fn func(context.Context) (T, error),
	get func(shelfRevision) (T, bool), put func(shelfRevision, T)) (T, error) {
	var zero T
	lookup := func(rev shelfRevision) (T, bool) {
		s.shelf.mu.Lock()
		defer s.shelf.mu.Unlock()
		return get(rev)
	}
	for tries := 0; tries < 3; tries++ {
		rev, err := s.shelfRevision(ctx, progress)
		if err != nil {
			return zero, err
		}
		if rev.bulk {
			return fn(ctx)
		}
		if val, ok := lookup(rev); ok {
			return val, nil
		}
		ch := s.shelf.load.DoChan(fmt.Sprintf("%s/%d/%d", key, rev.catalog, rev.progress), func() (any, error) {
			if val, ok := lookup(rev); ok {
				return val, nil
			}
			calc, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
			defer cancel()
			val, err := fn(calc)
			if err != nil {
				return nil, err
			}
			end, err := s.shelfRevision(calc, progress)
			if err != nil {
				return nil, err
			}
			if rev == end {
				s.shelf.mu.Lock()
				put(rev, val)
				s.shelf.mu.Unlock()
			}
			return val, nil
		})
		select {
		case <-ctx.Done():
			return zero, ctx.Err()
		case res := <-ch:
			if res.Err != nil {
				return zero, res.Err
			}
			if now, err := s.shelfRevision(ctx, progress); err == nil && now == rev {
				return res.Val.(T), nil
			}
		}
	}
	// Fall back to a direct load when catalog updates keep changing the revision.
	return fn(ctx)
}

func (s *Store) cachedBookCount(ctx context.Context, libraries []string, excludeNSFW bool, oneShot *bool, count func(context.Context) (int64, error)) (int64, error) {
	libraries = slices.Sorted(slices.Values(libraries))
	key, _ := json.Marshal([]any{libraries, excludeNSFW, oneShot})
	return shelfCachedByKey(ctx, s, "books-count:"+string(key), false, count)
}

type seriesPageResult struct {
	items []Series
	total int64
}

type bookPageResult struct {
	items []Book
	total int64
}

func (s *Store) cachedLibrarySeriesCount(ctx context.Context, library, nsfwMode string, count func(context.Context) (int64, error)) (int64, error) {
	key, _ := json.Marshal([]string{s.VisibilityCacheKey(ctx), library, nsfwMode})
	return shelfCachedByKey(ctx, s, "library-series-count:"+string(key), false, count)
}

func (s *Store) cachedVisibleSeriesCount(ctx context.Context) (int64, error) {
	visibility := "|v=" + s.VisibilityCacheKey(ctx)
	key := "visible-series-count" + visibility
	countsKey := "counts" + visibility
	return loadShelfCached(ctx, s, key, false, s.queryVisibleSeriesCount, func(rev shelfRevision) (int64, bool) {
		if hit, ok := s.shelf.items[countsKey]; ok && hit.revision == rev {
			return hit.value.(countsResult).series, true
		}
		if hit, ok := s.shelf.items[key]; ok && hit.revision == rev {
			return hit.value.(int64), true
		}
		return 0, false
	}, func(rev shelfRevision, count int64) {
		s.shelf.putItem(key, rev, count)
	})
}

func (s *Store) groupedShelfIDs(ctx context.Context, q SeriesQuery, library string) ([]string, error) {
	if _, scoped := UserScopeFromContext(ctx); !scoped {
		ctx = WithUserScope(ctx, UserScope{IsAdmin: true, AllowNSFW: true, ShowNSFW: s.ShowNSFW(ctx)})
	}
	visibility := s.VisibilityCacheKey(ctx)
	q.NSFWMode = "exclude"
	if s.ShowNSFW(ctx) {
		q.NSFWMode = "all"
	}
	encoded, _ := json.Marshal([]string{visibility, library, q.Sort})
	key := "grouped-series:" + string(encoded)
	return loadShelfCached(ctx, s, key, false, func(ctx context.Context) ([]string, error) {
		return s.queryGroupedShelfIDs(ctx, q)
	}, func(rev shelfRevision) ([]string, bool) {
		return s.shelf.grouped.get(key, rev)
	}, func(rev shelfRevision, ids []string) {
		s.shelf.grouped.put(key, rev, ids)
	})
}

func groupedShelfSort(sort string) (string, bool) {
	sort = strings.ToLower(strings.TrimSpace(sort))
	if sort == "" {
		return "metadata.titlesort,asc", true
	}
	field, direction, _ := strings.Cut(sort, ",")
	switch field {
	case "lastmodifieddate", "createddate", "bgmrank", "bgmscore", "metadata.titlesort":
		if direction == "" || direction == "asc" {
			return field + ",asc", true
		}
		if direction == "desc" {
			return field + ",desc", true
		}
	}
	return "", false
}

func (s *Store) groupedShelfPage(ctx context.Context, q SeriesQuery, library string) ([]Series, int64, error) {
	q = q.normalizedPage()
	for range 2 {
		revision, err := s.shelfRevision(ctx, false)
		if err != nil {
			return nil, 0, err
		}
		if revision.bulk {
			break
		}
		ids, err := s.groupedShelfIDs(ctx, q, library)
		if err != nil {
			return nil, 0, err
		}
		start := min(q.offset(), len(ids))
		pageIDs := ids[start:min(start+q.Size, len(ids))]
		byID, err := s.SeriesByIDs(ctx, pageIDs)
		if err != nil {
			return nil, 0, err
		}
		end, err := s.shelfRevision(ctx, false)
		if err != nil {
			return nil, 0, err
		}
		if revision != end || len(byID) != len(pageIDs) {
			continue
		}
		items := make([]Series, 0, len(pageIDs))
		for _, id := range pageIDs {
			items = append(items, byID[id])
		}
		return items, int64(len(ids)), nil
	}
	return s.querySeriesPage(ctx, q)
}

func (s *Store) SeriesPage(ctx context.Context, q SeriesQuery) ([]Series, int64, error) {
	common := !q.IncludeHidden && q.NSFWMode == "" && !q.Empty && !q.hasSeriesFilters() && len(q.LibraryIDs) <= 1
	library := ""
	if common && len(q.LibraryIDs) == 1 {
		library = q.LibraryIDs[0]
		common = s.IsLibraryAccessible(ctx, library)
	}
	if common && q.GroupBangumi {
		if sort, ok := groupedShelfSort(q.Sort); ok {
			q.Sort = sort
			return s.groupedShelfPage(ctx, q, library)
		}
	}
	sort := strings.ToLower(strings.TrimSpace(q.Sort))
	commonSort := sort == "" || sort == "lastmodifieddate,desc" || sort == "createddate,desc" ||
		sort == "bgmrank,asc" || sort == "metadata.titlesort,asc"
	commonSize := q.Size >= 6 && q.Size <= 80
	if !common || q.GroupBangumi || !commonSort || q.Page != 0 || !commonSize {
		return s.querySeriesPage(ctx, q)
	}
	key, _ := json.Marshal([]any{sort, library, q.Size})
	r, err := shelfCached(ctx, s, "series:"+string(key), false, func(ctx context.Context) (seriesPageResult, error) {
		items, total, err := s.querySeriesPage(ctx, q)
		return seriesPageResult{items, total}, err
	})
	return r.items, r.total, err
}

func (s *Store) BooksPage(ctx context.Context, q BookQuery) ([]Book, int64, error) {
	if !isRecentProgressQuery(q) || q.Size != 8 || q.Page != 0 || q.Unpaged ||
		q.Search != "" || q.SeriesID != "" || len(q.LibraryIDs)+len(q.ReadListIDs)+len(q.Tags)+len(q.Authors) != 0 || q.OneShot != nil || q.Empty {
		return s.queryBooksPage(ctx, q)
	}
	r, err := shelfCached(ctx, s, "continue-reading", true, func(ctx context.Context) (bookPageResult, error) {
		items, total, err := s.queryBooksPage(ctx, q)
		return bookPageResult{items, total}, err
	})
	return r.items, r.total, err
}

// WarmShelf is a single low-concurrency worker. A small debounce avoids
// regenerating expensive lists for every row in a scan or scrape batch.
func (s *Store) WarmShelf(ctx context.Context) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	optimize := time.NewTimer(30 * time.Second)
	defer optimize.Stop()
	var previous, warmed shelfRevision
	dirtySince := time.Now()
	started := false
	for {
		rev, err := s.shelfRevision(ctx, true)
		if err == nil {
			if previous != rev {
				previous = rev
				dirtySince = time.Now()
			}
			if !rev.bulk && (!started || (warmed != rev && time.Since(dirtySince) >= time.Second)) {
				catalog := !started || warmed.catalog != rev.catalog
				started, warmed = true, rev
				s.warmShelfQueries(ctx, catalog)
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		case <-optimize.C:
			latest, revErr := s.shelfRevision(ctx, false)
			if revErr != nil || latest.bulk || s.optimizeQueryPlanner(ctx) != nil {
				optimize.Reset(5 * time.Minute)
			} else {
				optimize.Reset(24 * time.Hour)
			}
		}
	}
}

func (s *Store) warmShelfQueries(ctx context.Context, catalog bool) {
	catalogCtx := ctx
	if _, scoped := UserScopeFromContext(ctx); !scoped {
		if admin, err := s.UserByID(ctx, PrimaryAdminUserID); err == nil {
			ctx = WithUserScope(ctx, admin.Scope())
		}
	}
	if catalog && ctx.Err() == nil {
		adminCtx := ctx
		scope, scoped := UserScopeFromContext(ctx)
		if scoped && scope.IsAdmin {
			scope.HiddenLibraries = nil
			adminCtx = WithUserScope(ctx, scope)
		} else {
			adminCtx = WithUserScope(ctx, UserScope{
				IsAdmin: true, AllowNSFW: true, ShowNSFW: s.ShowNSFW(ctx),
			})
		}
		s.warmCatalogSummaries(adminCtx)
		_, _ = s.Libraries(adminCtx, false)
		_, _ = s.GlobalPerformance(adminCtx)
		if personal, _ := UserScopeFromContext(ctx); len(personal.HiddenLibraries) > 0 {
			s.warmCatalogSummaries(ctx)
		}
	}
	_, _, _ = s.BooksPage(ctx, BookQuery{ReadStatus: []string{"IN_PROGRESS"}, Size: 8, Sort: "readProgress.readDate,desc"})
	if !catalog || ctx.Err() != nil {
		return
	}
	libraries, _ := s.LibrariesBasic(catalogCtx, true)
	_, _, _ = s.SeriesPage(ctx, SeriesQuery{Size: 36, Sort: "lastModifiedDate,desc", GroupBangumi: true})
	for _, library := range libraries[:min(len(libraries), 16)] {
		if ctx.Err() != nil {
			return
		}
		q := SeriesQuery{LibraryIDs: []string{library.ID}, Size: 36, Sort: "lastModifiedDate,desc", GroupBangumi: true}
		_, _, _ = s.SeriesPage(ctx, q)
		q.GroupBangumi = false
		_, _, _ = s.SeriesPage(ctx, q)
		q.Size = 35
		_, _, _ = s.SeriesPage(ctx, q)
	}
	for _, q := range []SeriesQuery{
		{Size: 18, Sort: "lastModifiedDate,desc"},
		{Size: 12, Sort: "createdDate,desc"},
		{Size: 26, Sort: "lastModifiedDate,desc"},
		{Size: 20, Sort: "createdDate,desc"},
		{Size: 36, Sort: "lastModifiedDate,desc"},
		{Size: 35, Sort: "lastModifiedDate,desc"},
		{Size: 36, Sort: "bgmRank,asc"},
		{Size: 35, Sort: "bgmRank,asc"},
	} {
		if ctx.Err() != nil {
			return
		}
		_, _, _ = s.SeriesPage(ctx, q)
		q.GroupBangumi = true
		_, _, _ = s.SeriesPage(ctx, q)
	}
	_, _ = s.Genres(ctx, nil)
	_, _ = s.Tags(ctx, nil)
	_, _ = s.Publishers(ctx, nil)
	_, _ = s.Authors(ctx, nil, "", "")
}

func (s *Store) warmCatalogSummaries(ctx context.Context) {
	_, _, _, _, _ = s.Counts(ctx)
	_, _, _, _ = s.ScrapeSummary(ctx)
	_, _ = s.NSFWSeriesCount(ctx)
}
