package database

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"fmt"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

type perfPlanStatement struct {
	sql  string
	args []any
	line string
}

type perfPlanContextKey struct{}

type perfPlanConnector struct {
	driver driver.Driver
	dsn    string
}

func (c perfPlanConnector) Driver() driver.Driver { return c.driver }

func (c perfPlanConnector) Connect(context.Context) (driver.Conn, error) {
	conn, err := c.driver.Open(c.dsn)
	if err != nil {
		return nil, err
	}
	return perfPlanConn{Conn: conn, query: conn.(driver.QueryerContext)}, nil
}

type perfPlanConn struct {
	driver.Conn
	query driver.QueryerContext
}

func (c perfPlanConn) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	if statements, ok := ctx.Value(perfPlanContextKey{}).(*[]perfPlanStatement); ok {
		values := make([]any, len(args))
		for i, arg := range args {
			values[i] = arg.Value
			if arg.Name != "" {
				values[i] = sql.Named(arg.Name, arg.Value)
			}
		}
		*statements = append(*statements, perfPlanStatement{query, values, perfPlanSource()})
	}
	return c.query.QueryContext(ctx, query, args)
}

func perfPlanSource() string {
	var pcs [16]uintptr
	frames := runtime.CallersFrames(pcs[:runtime.Callers(2, pcs[:])])
	for {
		frame, more := frames.Next()
		if strings.Contains(frame.Function, "/internal/database.") && !strings.HasSuffix(frame.File, "_test.go") {
			return fmt.Sprintf("%s:%d", filepath.Base(frame.File), frame.Line)
		}
		if !more {
			return "unknown SQL call site"
		}
	}
}

func perfPlanFixture(t *testing.T, analyze bool) (*Store, string, string, []string) {
	t.Helper()
	store := openR1AStore(t)
	store.ftsStopCancel()
	store.ftsWG.Wait()
	for _, lib := range []string{"left", "right", "layer-a", "layer-b", "hidden"} {
		r1aLibrary(t, store, lib, lib != "hidden")
	}
	insertCatalogSeries(t, store, "layer-a", "physical-a", "Layer Work", make([]catalogBookTime, 3))
	insertCatalogSeries(t, store, "layer-b", "physical-b", "Layer Work", make([]catalogBookTime, 3))
	r1aExec(t, store, "UPDATE series SET relative_path='layer-work' WHERE library_id IN ('layer-a','layer-b')")
	r1aExec(t, store, "UPDATE books SET name=printf('Vol %d.cbz',number_sort) WHERE library_id IN ('layer-a','layer-b')")
	union, _, err := store.CreateUnionLibrary(t.Context(), "Union", true, []string{"layer-a", "layer-b"})
	if err != nil {
		t.Fatal(err)
	}
	var unionSeries string
	if err := store.db.QueryRow("SELECT id FROM series WHERE library_id=?", union.ID).Scan(&unionSeries); err != nil {
		t.Fatal(err)
	}
	books, _, err := store.BooksPage(t.Context(), BookQuery{SeriesID: unionSeries})
	if err != nil || len(books) < 3 {
		t.Fatalf("union fixture has %d books, error %v", len(books), err)
	}
	unionBooks := make([]string, len(books))
	for i, book := range books {
		unionBooks[i] = book.ID
	}

	// The skew includes a dominant book library, a selective subject, and an
	// activity user with far fewer progress rows than all other users combined.
	r1aExec(t, store, `
WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<240)
INSERT INTO series(id,library_id,cid,name,relative_path,sort_created_at,sort_modified_at,created_at,updated_at,seen_scan_id)
SELECT printf('series-%03d',i),CASE WHEN i%12=0 THEN 'right' ELSE 'left' END,
 printf('cid-%03d',i), CASE WHEN i=1 THEN 'Silver Meridian' ELSE printf('Synthetic Work %03d',i) END,
 printf('series-%03d',i),printf('2026-01-%02d',i%28+1),printf('2026-02-%02d',i%28+1),'2000','2000','scan' FROM n`)
	r1aExec(t, store, `
WITH RECURSIVE volumes(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM volumes WHERE n<8)
INSERT INTO books(id,series_id,library_id,file_id,parent_cid,name,size,pick_code,number_sort,created_at,updated_at,seen_scan_id)
SELECT s.id||'-'||n,s.id,s.library_id,s.id||'/'||n,s.cid,printf('Vol %02d.cbz',n),4096,'',n,'2000','2000','scan'
FROM series s CROSS JOIN volumes WHERE s.library_id IN ('left','right')`)
	r1aExec(t, store, `
INSERT INTO series_metadata(series_id,bgm_subject_id,is_nsfw,tags_json,genres_json,updated_at)
SELECT id,CASE WHEN id IN ('series-001','series-012',?) THEN 41 ELSE rowid+100 END,
 id LIKE '%7', CASE WHEN id='series-001' THEN '["common","rare"]' ELSE '["common"]' END,
 CASE WHEN id LIKE '%2' THEN '["adventure"]' ELSE '[]' END,'2000'
FROM series`, unionSeries)
	r1aExec(t, store, `INSERT INTO series_tags SELECT series_id,value FROM series_metadata,json_each(tags_json)`)
	r1aExec(t, store, `INSERT INTO series_genres SELECT series_id,value FROM series_metadata,json_each(genres_json)`)
	r1aExec(t, store, `
INSERT INTO book_read_progress(user_id,book_id,series_id,completed,page,updated_at)
SELECT CASE WHEN number_sort=2 AND series_id IN ('series-001','series-012','series-013')
 THEN 'reader' ELSE 'other-'||number_sort END,id,series_id,number_sort=1,2,'2026-01-01T00:00:00Z'
FROM books`)
	r1aExec(t, store, `INSERT INTO book_page_progress(user_id,book_id,series_id,last_loaded_page,max_loaded_page,page_count,updated_at)
VALUES('reader','series-001-2','series-001',2,2,8,'2000')`)
	r1aExec(t, store, `INSERT INTO book_metadata(book_id,title) SELECT id,'Synthetic volume' FROM books`)
	if !store.ensureSearchFTSFresh(t.Context(), "s") {
		t.Fatal("series FTS fixture is not ready")
	}
	requireNoPlannerStats(t, store)
	if analyze {
		r1aExec(t, store, "ANALYZE")
		var stats int
		if err := store.db.QueryRow("SELECT count(*) FROM sqlite_stat1").Scan(&stats); err != nil || stats == 0 {
			t.Fatalf("ANALYZE produced %d statistics rows, error %v", stats, err)
		}
	}

	// Use the production driver for both execution and EXPLAIN. Keep the
	// original DB for cleanup. Only the production-call context is recorded.
	original := store.db
	traced := sql.OpenDB(perfPlanConnector{original.Driver(), SQLiteFileURI(store.Path(), "")})
	t.Cleanup(func() {
		store.db = original
		_ = traced.Close()
	})
	store.db = traced
	return store, union.ID, unionSeries, unionBooks
}

func TestPerfQueryPlans(t *testing.T) {
	for _, analyze := range []bool{false, true} {
		name := "fresh"
		if analyze {
			name = "analyzed"
		}
		t.Run(name, func(t *testing.T) {
			store, union, unionSeries, unionBooks := perfPlanFixture(t, analyze)
			scope := UserScope{UserID: "reader", AllowedLibraryIDs: []string{"left", "right", union, "layer-a", "layer-b"}}
			ctx := WithUserScope(t.Context(), scope)
			left := []string{"left"}
			type shelfCase struct {
				name  string
				query SeriesQuery
				total int64
			}
			for _, tc := range []shelfCase{
				{"single-default", SeriesQuery{LibraryIDs: left, Size: 20}, 196},
				{"single-updated", SeriesQuery{LibraryIDs: left, Size: 20, Sort: "lastModifiedDate,desc"}, 196},
				{"single-added", SeriesQuery{LibraryIDs: left, Size: 20, Sort: "createdDate,desc"}, 196},
				{"single-offset", SeriesQuery{LibraryIDs: left, Size: 20, Page: 8}, 196},
				{"all-visible", SeriesQuery{Size: 20}, 217},
				{"all-updated", SeriesQuery{Size: 20, Sort: "lastModifiedDate,desc"}, 217},
				{"all-added", SeriesQuery{Size: 20, Sort: "createdDate,desc"}, 217},
				{"union", SeriesQuery{LibraryIDs: []string{union}, Size: 20}, 1},
				{"rare-tag", SeriesQuery{Tags: []string{"rare"}, Size: 20}, 1},
				{"common-tag", SeriesQuery{Tags: []string{"common"}, Size: 20}, 217},
				{"category", SeriesQuery{Genres: []string{"adventure"}, Size: 20}, 24},
				{"fts", SeriesQuery{Search: "Silver Meridian", Sort: "relevance,asc", Size: 20}, 1},
				{"grouped-single", SeriesQuery{LibraryIDs: left, GroupBangumi: true, Size: 20}, 196},
				{"grouped-all", SeriesQuery{GroupBangumi: true, Size: 20}, 215},
				{"grouped-filtered", SeriesQuery{GroupBangumi: true, Tags: []string{"common"}, Size: 20}, 215},
				{"grouped-rare", SeriesQuery{GroupBangumi: true, Tags: []string{"rare"}, Size: 20}, 1},
			} {
				t.Run(tc.name, func(t *testing.T) {
					perfExplain(t, store, ctx, tc.name, analyze, func(ctx context.Context) error {
						items, total, err := store.SeriesPage(ctx, tc.query)
						if total != tc.total || len(items) != min(tc.query.Size, int(tc.total)-tc.query.offset()) {
							t.Errorf("series page returned %d/%d, want total %d", len(items), total, tc.total)
						}
						return err
					})
				})
			}
			t.Run("continue-reading", func(t *testing.T) {
				perfExplain(t, store, ctx, "continue-reading", analyze, func(ctx context.Context) error {
					activity, err := store.ReadingActivity(ctx, ReadingActivityQuery{InProgressOnly: true, MergeBangumi: true, Size: 8})
					if len(activity.Groups) != 2 || activity.TotalBooks != 3 {
						t.Errorf("activity returned %d groups and %d books", len(activity.Groups), activity.TotalBooks)
					}
					return err
				})
			})
			t.Run("series-detail", func(t *testing.T) {
				perfExplain(t, store, ctx, "series-detail", analyze, func(ctx context.Context) error {
					summary, err := store.SeriesDetailSummary(ctx, "series-001")
					if err != nil || summary.BookID != "series-001-2" || summary.Progress.BooksCount != 8 {
						return fmt.Errorf("series detail summary: %+v, %v", summary, err)
					}
					versions, err := store.LookupSeriesByBangumiSubject(ctx, 41)
					if err != nil || len(versions) != 3 {
						return fmt.Errorf("versions: %d, %v", len(versions), err)
					}
					sources, bookSources, err := store.UnionSeriesSourceDetails(ctx, unionSeries, unionBooks, true)
					if err != nil || len(sources) != 2 || len(bookSources) != len(unionBooks) {
						return fmt.Errorf("union sources: %d series, %d books, %v", len(sources), len(bookSources), err)
					}
					if _, err := store.SeriesBooksMetadataByID(ctx, "series-001"); err != nil {
						return err
					}
					items, total, err := store.BooksPage(ctx, BookQuery{SeriesID: "series-001", DirectSeriesAccess: true, Size: 3, Offset: 2})
					if err != nil || total != 8 || len(items) != 3 || items[0].ID != "series-001-3" {
						return fmt.Errorf("volume page: %d/%d, %v", len(items), total, err)
					}
					return nil
				})
			})
			t.Run("book-detail", func(t *testing.T) {
				perfExplain(t, store, ctx, "book-detail", analyze, func(ctx context.Context) error {
					book, err := store.BookByID(ctx, "series-001-2")
					if err != nil {
						return err
					}
					meta, ok, err := store.BookMetadataByID(ctx, book.ID)
					if err != nil || !ok || meta.Title == "" {
						return fmt.Errorf("book metadata found=%v, %v", ok, err)
					}
					p, ok, err := store.BookReadProgress(ctx, book.ID)
					if err != nil || !ok || p.Page == nil || *p.Page != 2 {
						return fmt.Errorf("book progress found=%v, %v", ok, err)
					}
					page, ok, err := store.BookPageProgress(ctx, book.ID)
					if err != nil || !ok || page.LastLoadedPage != 2 {
						return fmt.Errorf("book page progress found=%v, %v", ok, err)
					}
					if _, _, err := store.ArchiveIndexStats(ctx, book.ID); err != nil {
						return err
					}
					if _, _, err := store.BookDownloadStats(ctx, book.ID); err != nil {
						return err
					}
					next, err := store.NextBookInSeries(ctx, book)
					if err != nil || next.ID != "series-001-3" {
						return fmt.Errorf("next book = %q, %v", next.ID, err)
					}
					prev, err := store.PreviousBookInSeries(ctx, book)
					if err != nil || prev.ID != "series-001-1" {
						return fmt.Errorf("previous book = %q, %v", prev.ID, err)
					}
					return nil
				})
			})
		})
	}
}

type perfPlanCheck struct {
	sqlPart  string
	required []string
}

func perfPlanChecks(name string) []perfPlanCheck {
	switch name {
	case "continue-reading":
		return []perfPlanCheck{
			{"WITH matching AS", []string{"(user_id=? AND completed=?)", "(user_id=? AND book_id=?)", "SEARCH b USING INDEX sqlite_autoindex_books_1 (id=?)", "SEARCH s USING INDEX sqlite_autoindex_series_1 (id=?)", "(group_key=? AND day_key=?)"}},
		}
	case "series-detail":
		return []perfPlanCheck{
			{"WITH scoped_books AS", []string{"(series_id=?)", "(user_id=? AND book_id=?)"}},
			{"WHERE sm.bgm_subject_id=?", []string{"(bgm_subject_id=?)", "SEARCH s USING INDEX sqlite_autoindex_series_1 (id=?)"}},
			{"FROM union_series_sources uss", []string{"(union_series_id=?)"}},
			{"FROM union_book_sources ubs", []string{"(union_book_id=?)", "(id=?)"}},
			{"SELECT count(*) FROM books b", []string{"idx_books_series_eff_number (series_id=?)"}},
			{"FROM books b INDEXED BY idx_books_series_eff_number LEFT JOIN zip_indexes", []string{"idx_books_series_eff_number (series_id=?)", "(book_id=?)"}},
		}
	case "book-detail":
		return []perfPlanCheck{
			{"WHERE b.id=?", []string{"SEARCH b USING INDEX sqlite_autoindex_books_1 (id=?)", "(book_id=?)"}},
			{"FROM book_metadata WHERE book_id=?", []string{"(book_id=?)"}},
			{"FROM book_read_progress WHERE user_id=? AND book_id=?", []string{"(user_id=? AND book_id=?)"}},
			{"FROM book_page_progress WHERE user_id=? AND book_id=?", []string{"(user_id=? AND book_id=?)"}},
			{"FROM zip_indexes WHERE book_id=?", []string{"(book_id=?)"}},
			{"FROM book_download_stats WHERE book_id=?", []string{"(book_id=?)"}},
			{"FROM books cur", []string{"SEARCH cur USING INDEX sqlite_autoindex_books_1 (id=?)", "(series_id=? AND effective_number_sort=? AND name=?"}},
		}
	case "fts":
		return []perfPlanCheck{{"WITH _cand(series_id)", []string{"SCAN f VIRTUAL TABLE INDEX", "SEARCH s USING INDEX sqlite_autoindex_series_1 (id=?)"}}}
	case "rare-tag", "common-tag", "category":
		return []perfPlanCheck{
			{"SELECT count(*) FROM (", []string{"SCAN f VIRTUAL TABLE INDEX", "SEARCH s USING INDEX sqlite_autoindex_series_1 (id=?)"}},
			{"ORDER BY COALESCE", []string{"SCAN f VIRTUAL TABLE INDEX", "SEARCH s USING INDEX sqlite_autoindex_series_1 (id=?)"}},
		}
	case "grouped-single", "grouped-all":
		return []perfPlanCheck{
			{"WITH grouped AS MATERIALIZED", []string{"MATERIALIZE grouped", "(library_id=?)", "SEARCH s USING INDEX sqlite_autoindex_series_1 (id=?)"}},
		}
	case "grouped-filtered", "grouped-rare":
		return []perfPlanCheck{
			{"WITH grouped AS MATERIALIZED", []string{"MATERIALIZE grouped", "SCAN f VIRTUAL TABLE INDEX", "SEARCH s USING INDEX sqlite_autoindex_series_1 (id=?)"}},
		}
	case "single-added":
		return []perfPlanCheck{{"ORDER BY s.sort_created_at", []string{"idx_series_lib_sort_cre (library_id=?)"}}}
	case "single-updated":
		return []perfPlanCheck{{"ORDER BY s.sort_modified_at", []string{"idx_series_lib_sort_mod (library_id=?)"}}}
	case "all-visible", "all-updated", "all-added":
		return []perfPlanCheck{{" LIMIT ? OFFSET ?", []string{"(is_nsfw=?)", "SEARCH s|SCAN s"}}}
	default:
		return []perfPlanCheck{{" LIMIT ? OFFSET ?", []string{"(library_id=?)"}}}
	}
}

func perfExplain(t *testing.T, store *Store, ctx context.Context, name string, analyzed bool, call func(context.Context) error) {
	t.Helper()
	started := time.Now()
	var statements []perfPlanStatement
	if err := call(context.WithValue(ctx, perfPlanContextKey{}, &statements)); err != nil {
		t.Fatal(err)
	}
	checks := perfPlanChecks(name)
	seen := make([]int, len(checks))
	for _, stmt := range statements {
		sqlText := strings.Join(strings.Fields(stmt.sql), " ")
		plan := explainR1A(t, store, stmt.sql, stmt.args...)
		for i, check := range checks {
			if !strings.Contains(sqlText, check.sqlPart) {
				continue
			}
			seen[i]++
			for _, required := range check.required {
				if !perfPlanContains(plan, required) {
					t.Errorf("%s missing %q\nSQL: %s\nplan:\n%s", stmt.line, required, sqlText, plan)
				}
			}
		}
		perfCheckPlanShape(t, name, analyzed, stmt, sqlText, plan)
	}
	for i, check := range checks {
		if seen[i] == 0 {
			t.Errorf("no production statement matched %q", check.sqlPart)
		}
	}
	if name == "continue-reading" && len(statements) > 2 {
		t.Errorf("continue reading ran %d SQL statements, want at most 2", len(statements))
	}
	t.Logf("explained %d production statements in %s", len(statements), time.Since(started))
}

func perfPlanContains(plan, alternatives string) bool {
	for _, key := range strings.Split(alternatives, "|") {
		if strings.Contains(plan, key) {
			return true
		}
	}
	return false
}

// SCAN on a materialized result, a small lookup table or an FTS virtual
// table with a MATCH constraint does not mean a scan of the base catalog.
func perfCheckPlanShape(t *testing.T, name string, analyzed bool, stmt perfPlanStatement, query, plan string) {
	t.Helper()
	fail := func(reason string) {
		t.Errorf("%s %s\nSQL: %s\nargs: %v\nplan:\n%s", stmt.line, reason, query, stmt.args, plan)
	}
	finding := func(reason string) {
		t.Logf("PERF_BASELINE_FINDING: %s %s\nSQL: %s\nargs: %v\nplan:\n%s", stmt.line, reason, query, stmt.args, plan)
	}
	allVisible := name == "all-visible" || name == "all-updated" || name == "all-added"
	grouped := strings.HasPrefix(query, "WITH grouped AS MATERIALIZED")
	for _, alias := range []string{"books", "b", "ub", "cur", "series", "s", "sf", "_slib", "series_metadata", "sm", "gm",
		"sm_nsfw", "sm_n", "book_read_progress", "book_page_progress", "p", "book_metadata", "bm",
		"zip_indexes", "z", "book_download_stats", "union_book_sources", "ubs", "union_series_sources", "uss"} {
		scans := 0
		for _, step := range strings.Split(plan, "\n") {
			if step == "SCAN "+alias || strings.HasPrefix(step, "SCAN "+alias+" ") {
				scans++
			}
		}
		if scans == 0 {
			continue
		}
		switch {
		case scans == 1 && alias == "b" && strings.Contains(query, "FROM scoped_books b") && perfPlanContains(plan, "SEARCH b USING INDEX"):
			// The ordered reading target scans just the materialized volumes of this series.
		case scans == 1 && alias == "s" && grouped && strings.Contains(query, "LEFT JOIN _page s") && strings.Contains(plan, "SCAN s LEFT-JOIN"):
			// This s aliases the bounded _page CTE, not the series table.
		case scans == 1 && alias == "s" && allVisible && analyzed && strings.HasPrefix(query, "SELECT s.id,") && strings.Contains(query, " LIMIT ? OFFSET ?"):
			switch name {
			case "all-visible":
				finding("ANALYZE selects a single full series table scan for the all-library title order")
			case "all-updated", "all-added":
				index := "idx_series_sort_mod"
				if name == "all-added" {
					index = "idx_series_sort_cre"
				}
				if !strings.Contains(plan, "SCAN s USING INDEX "+index) || strings.Contains(plan, "TEMP B-TREE") {
					fail("the existing date-ordered index walk degraded to a scan without index ordering")
				} else {
					finding("ANALYZE walks one date-ordered series index without a library_id seek; LIMIT can stop the walk early")
				}
			}
		default:
			fail("unexpected base-table scan of " + alias)
		}
	}
	switch {
	case strings.HasPrefix(query, "SELECT count(*), coalesce(sum(size),0) FROM books WHERE library_id IN"):
		// A cold all-library series total also computes book totals and bytes.
		if !strings.Contains(plan, "SEARCH books USING COVERING INDEX idx_books_library_size (library_id=?)") {
			fail("all-library totals lost their covering library/size index")
		} else {
			finding("cold all-library series total also walks the visible book index to sum sizes")
		}
	case strings.Contains(query, "WHERE sm.bgm_subject_id=?") && !strings.Contains(plan, "(user_id=? AND series_id=?"):
		if strings.Count(plan, "(user_id=? AND completed=?)") != 1 {
			fail("version progress lost its user/completion index")
		} else {
			finding("correlated version progress walks the user's completed rows without a series_id seek")
		}
	case strings.Contains(query, "FROM books cur"):
		if strings.Count(plan, "SEARCH b USING INDEX idx_books_series_eff_number (series_id=?") != 3 || strings.Contains(plan, "TEMP B-TREE") {
			fail("adjacent volume must use three bounded series range seeks without sorting")
		}
	case grouped:
		sortLimit := 2
		if strings.Contains(query, "LEFT JOIN _page s") {
			sortLimit = 3
		}
		if strings.Count(plan, "MATERIALIZE grouped") != 1 || strings.Count(plan, "TEMP B-TREE FOR ORDER BY") > sortLimit {
			fail("grouped shelf exceeded the materialization or sort budget")
		} else if strings.HasSuffix(name, "-rare") {
			if perfPlanContains(plan, "SEARCH s USING INDEX idx_series_seen_scan (library_id=?)|SEARCH s USING INDEX idx_series_library_name (library_id=?)") {
				finding("rare grouped tag still drives from the visible library slice before applying FTS candidates")
			}
		} else if strings.Contains(query, "SELECT s.id FROM grouped") && strings.Count(plan, "TEMP B-TREE FOR ORDER BY") > 1 {
			finding("cold grouped shelf sorts the window input and all representative IDs before paging")
		}
	case strings.HasPrefix(query, "SELECT s.id,s.library_id,") && strings.Contains(query, " LIMIT ? OFFSET ?"):
		sorts := strings.Count(plan, "TEMP B-TREE FOR ORDER BY")
		if sorts > 1 || (sorts > 0 && (name == "single-updated" || name == "single-added")) {
			fail("shelf exceeded the ORDER BY sort budget")
		} else if sorts > 0 && (name == "single-default" || name == "single-offset" || name == "union" || allVisible) {
			finding("shelf sorts qualifying series before applying LIMIT/OFFSET")
		}
	}
}
