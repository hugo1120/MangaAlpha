package database

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
)

func TestBooksPageCountCache(t *testing.T) {
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "book-count.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	for _, id := range []string{"a", "b", "c"} {
		if err := s.UpsertLibrary(ctx, Library{ID: id, Name: id, RootCID: id, Enabled: true}); err != nil {
			t.Fatal(err)
		}
	}
	seedV33Book(t, s, "a", "regular", "regular-1")
	seedV33Book(t, s, "a", "regular", "regular-2")
	seedV33Book(t, s, "b", "adult", "adult-1")
	seedV33Book(t, s, "b", "single", "single-1")
	seedV33Book(t, s, "c", "denied", "denied-1")
	execV33(t, s, "INSERT INTO series_metadata(series_id,is_nsfw,updated_at) VALUES('adult',1,'')")

	newUser := func(name string, hidden []string, show bool) User {
		t.Helper()
		u, err := s.CreateUser(ctx, CreateUserInput{
			Username: name, Password: "test-password", AllowedLibraryIDs: []string{"a", "b"}, AllowNSFW: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.SetUserPreferences(ctx, u.ID, &show, &hidden); err != nil {
			t.Fatal(err)
		}
		u, err = s.UserByID(ctx, u.ID)
		if err != nil {
			t.Fatal(err)
		}
		return u
	}
	hiddenB := newUser("hidden-b", []string{"b"}, false)
	hiddenA := newUser("hidden-a", []string{"a"}, false)
	showAdult := newUser("show-adult", []string{"a"}, true)

	check := func(ctx context.Context, q BookQuery, want int64, wantItems int) {
		t.Helper()
		items, total, err := s.BooksPage(ctx, q)
		if err != nil || total != want || len(items) != wantItems {
			t.Fatalf("user %s query %+v: total=%d items=%d err=%v, want %d/%d",
				UserIDFromContext(ctx), q, total, len(items), err, want, wantItems)
		}
	}
	bCtx := WithUserScope(ctx, hiddenB.Scope())
	aCtx := WithUserScope(ctx, hiddenA.Scope())
	adultCtx := WithUserScope(ctx, showAdult.Scope())
	check(bCtx, BookQuery{Size: 1}, 2, 1)
	check(bCtx, BookQuery{Size: 1}, 2, 1)

	// A sentinel in the warmed entry proves the next page reads the cached count.
	const key = `books-count:[["a"],true,null]`
	s.shelf.mu.Lock()
	entry, found := s.shelf.items[key]
	if found {
		s.shelf.items[key] = shelfCacheEntry{entry.revision, int64(13)}
	}
	s.shelf.mu.Unlock()
	if !found {
		t.Fatal("BooksPage did not cache the resolved count")
	}
	check(bCtx, BookQuery{Size: 2, Page: 1, Sort: "name,desc"}, 13, 0)
	s.shelf.mu.Lock()
	s.shelf.items[key] = entry
	s.shelf.mu.Unlock()

	check(aCtx, BookQuery{}, 1, 1)
	check(adultCtx, BookQuery{}, 2, 2)
	check(bCtx, BookQuery{LibraryIDs: []string{"b", "c"}}, 1, 1)
	check(bCtx, BookQuery{LibraryIDs: []string{"c"}}, 0, 0)
	check(WithUserScope(ctx, UserScope{UserID: "no-libraries"}), BookQuery{}, 0, 0)
	check(adultCtx, BookQuery{LibraryIDs: []string{"b", "a", "b"}}, 4, 4)
	check(adultCtx, BookQuery{LibraryIDs: []string{"a", "b"}}, 4, 4)
	yes, no := true, false
	onlyOneShot := BookQuery{OneShot: &yes}
	regularOnly := BookQuery{OneShot: &no}
	check(aCtx, onlyOneShot, 0, 0)
	check(aCtx, regularOnly, 1, 1)

	seedV33Book(t, s, "a", "regular", "regular-3")
	check(bCtx, BookQuery{}, 3, 3)
	execV33(t, s, "DELETE FROM books WHERE id='regular-3'")
	check(bCtx, BookQuery{}, 2, 2)
	execV33(t, s, "UPDATE series_metadata SET is_nsfw=0 WHERE series_id='adult'")
	check(aCtx, BookQuery{}, 2, 2)
	execV33(t, s, "UPDATE series_metadata SET is_nsfw=1 WHERE series_id='adult'")
	check(aCtx, BookQuery{}, 1, 1)
	if err := s.SetSeriesOneShotOverride(ctx, "single", true); err != nil {
		t.Fatal(err)
	}
	check(aCtx, onlyOneShot, 1, 1)
	check(aCtx, regularOnly, 0, 0)
	seedV33Book(t, s, "b", "single", "single-2")
	check(aCtx, onlyOneShot, 0, 0)
	check(aCtx, regularOnly, 2, 2)
	execV33(t, s, "DELETE FROM books WHERE id='single-2'")
	check(aCtx, onlyOneShot, 1, 1)
	if err := s.SetSeriesOneShotOverride(ctx, "single", false); err != nil {
		t.Fatal(err)
	}
	check(aCtx, onlyOneShot, 0, 0)

	// A reader bypasses both lookup and population while a bulk revision is active.
	check(bCtx, BookQuery{}, 2, 2)
	execV33(t, s, "UPDATE shelf_revision SET bulk_mode=1 WHERE id=1")
	execV33(t, s, "DELETE FROM books WHERE id='regular-1'")
	check(bCtx, BookQuery{}, 1, 1)
	s.shelf.mu.Lock()
	cachedDuringBulk := s.shelf.items[key].value
	s.shelf.mu.Unlock()
	if cachedDuringBulk != int64(2) {
		t.Fatalf("bulk read replaced cached total with %v", cachedDuringBulk)
	}
	execV33(t, s, "UPDATE shelf_revision SET bulk_mode=0,catalog=catalog+1 WHERE id=1")
	check(bCtx, BookQuery{}, 1, 1)
	canceled, cancel := context.WithCancel(bCtx)
	cancel()
	if _, _, err := s.BooksPage(canceled, BookQuery{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled BooksPage: %v", err)
	}
}

func TestUserShowNSFWShelfRevisionMigration(t *testing.T) {
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "preferences.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if _, err := s.ClaimAdmin(ctx, "owner", "test-password"); err != nil {
		t.Fatal(err)
	}
	user, err := s.CreateUser(ctx, CreateUserInput{Username: "reader", Password: "test-password", AllowNSFW: true})
	if err != nil {
		t.Fatal(err)
	}
	execV33(t, s, "DROP TRIGGER fk115_shelf_users_show_nsfw_update")
	for range 2 {
		if err := applyMigrations(s.db); err != nil {
			t.Fatal(err)
		}
	}
	revision := func() int64 {
		t.Helper()
		rev, err := s.shelfRevision(ctx, false)
		if err != nil {
			t.Fatal(err)
		}
		return rev.catalog
	}
	before := revision()
	if _, err := s.SetUserShowNSFW(ctx, user.ID, true); err != nil {
		t.Fatal(err)
	}
	if after := revision(); after != before+1 {
		t.Fatalf("NSFW preference revision %d -> %d", before, after)
	}
}

func TestShelfCacheGroupingRankAndCatalogVisibility(t *testing.T) {
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "shelf.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	a := Library{ID: "local", Name: "Local", ProviderType: ProviderLocal, RootPath: "/fixture", Enabled: true}
	b := Library{ID: "remote", Name: "Remote", RootCID: "fixture", Enabled: true}
	for _, lib := range []Library{a, b} {
		if err := s.UpsertLibrary(ctx, lib); err != nil {
			t.Fatal(err)
		}
	}
	insertCatalogSeries(t, s, a.ID, "a-anchor", "Anchor", []catalogBookTime{{modified: "2023-01-01T00:00:00Z"}})
	insertCatalogSeries(t, s, b.ID, "b-edition", "Edition", []catalogBookTime{{modified: "2025-01-01T00:00:00Z"}})
	insertCatalogSeries(t, s, a.ID, "c-ranked", "Ranked", []catalogBookTime{{modified: "2024-01-01T00:00:00Z"}})
	insertCatalogSeries(t, s, a.ID, "d-unknown", "Unknown", []catalogBookTime{{modified: "2022-01-01T00:00:00Z"}})
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := s.DB().Exec(sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO series_metadata(series_id,bgm_subject_id,bgm_rank,updated_at)
VALUES ('a-anchor',100,NULL,''),('b-edition',100,1,''),('c-ranked',200,20,'')`)
	check := func(q SeriesQuery, total int64, want ...string) {
		t.Helper()
		items, n, err := s.SeriesPage(ctx, q)
		got := make([]string, 0, len(items))
		for _, item := range items {
			got = append(got, item.ID)
		}
		if err != nil || n != total || !reflect.DeepEqual(got, want) {
			t.Fatalf("query %+v: total %d items %v err %v; want total %d, items %v", q, n, got, err, total, want)
		}
	}
	q := SeriesQuery{Size: 36, Sort: "bgmRank,asc", GroupBangumi: true}
	check(q, 3, "a-anchor", "c-ranked", "d-unknown")
	check(q, 3, "a-anchor", "c-ranked", "d-unknown") // cache hit
	date := SeriesQuery{Size: 36, Sort: "lastModifiedDate,desc", GroupBangumi: true}
	check(date, 3, "a-anchor", "c-ranked", "d-unknown")
	check(SeriesQuery{Size: 1, Page: 1, Sort: q.Sort, GroupBangumi: true}, 3, "c-ranked")
	check(SeriesQuery{Size: 36, Sort: q.Sort}, 4, "b-edition", "c-ranked", "a-anchor", "d-unknown")
	check(SeriesQuery{Size: 36, Sort: q.Sort, GroupBangumi: true, LibraryIDs: []string{b.ID}}, 1, "b-edition")

	// Hidden versions must stop contributing to sorting without exposing the hidden row.
	b.Enabled = false
	if err := s.UpsertLibrary(ctx, b); err != nil {
		t.Fatal(err)
	}
	check(q, 3, "c-ranked", "a-anchor", "d-unknown")
	check(date, 3, "c-ranked", "a-anchor", "d-unknown")

	exec(`UPDATE series_metadata SET is_nsfw=1 WHERE series_id='c-ranked'`)
	check(q, 2, "a-anchor", "d-unknown")
	if err := s.SetSetting(ctx, "show_nsfw", "true"); err != nil {
		t.Fatal(err)
	}
	check(q, 3, "c-ranked", "a-anchor", "d-unknown")
}

func TestGroupBangumiPrefersMostBooksAndUnionTieBreak(t *testing.T) {
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "group_most_books.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })

	unionLib := Library{ID: "lib-union", Name: "AAA Union", ProviderType: ProviderUnion, RootCID: "union:lib-union", Enabled: true}
	normalLib := Library{ID: "lib-normal", Name: "ZZZ Normal", ProviderType: ProviderLocal, RootCID: "local:/fixture", RootPath: "/fixture", Enabled: true}
	for _, lib := range []Library{unionLib, normalLib} {
		if err := s.UpsertLibrary(ctx, lib); err != nil {
			t.Fatal(err)
		}
	}

	// Same bgm_subject_id=500: normal library has MORE books (3 vs 1) -> must beat union library.
	insertCatalogSeries(t, s, unionLib.ID, "a-union-short", "Short Union", []catalogBookTime{
		{modified: "2025-05-01T00:00:00Z"},
	})
	insertCatalogSeries(t, s, normalLib.ID, "z-normal-full", "Full Normal", []catalogBookTime{
		{modified: "2024-01-01T00:00:00Z"},
		{modified: "2024-01-02T00:00:00Z"},
		{modified: "2024-01-03T00:00:00Z"},
	})

	// Same bgm_subject_id=600: equal book counts (2 vs 2) -> union library wins tie-break.
	insertCatalogSeries(t, s, normalLib.ID, "a-normal-tie", "Tie Normal", []catalogBookTime{
		{modified: "2024-02-01T00:00:00Z"},
		{modified: "2024-02-02T00:00:00Z"},
	})
	insertCatalogSeries(t, s, unionLib.ID, "z-union-tie", "Tie Union", []catalogBookTime{
		{modified: "2024-03-01T00:00:00Z"},
		{modified: "2024-03-02T00:00:00Z"},
	})

	if _, err := s.DB().Exec(`INSERT INTO series_metadata(series_id,bgm_subject_id,bgm_rank,updated_at) VALUES
		('a-union-short',500,5,''),
		('z-normal-full',500,NULL,''),
		('a-normal-tie',600,20,''),
		('z-union-tie',600,20,'')`); err != nil {
		t.Fatal(err)
	}

	items, total, err := s.SeriesPage(ctx, SeriesQuery{Size: 20, Sort: "bgmRank,asc", GroupBangumi: true})
	if err != nil {
		t.Fatal(err)
	}
	if total != 2 || len(items) != 2 {
		t.Fatalf("total=%d len=%d, want 2", total, len(items))
	}
	// Group 500 still gets group-level bgm_rank=5 from a-union-short, but picks z-normal-full (3 books).
	if items[0].ID != "z-normal-full" || items[0].BooksCount != 3 {
		t.Fatalf("items[0] = %s (books=%d), want z-normal-full (books=3)", items[0].ID, items[0].BooksCount)
	}
	// Group 600 tie-breaks 2 vs 2 to union edition z-union-tie.
	if items[1].ID != "z-union-tie" || items[1].BooksCount != 2 {
		t.Fatalf("items[1] = %s (books=%d), want z-union-tie (books=2)", items[1].ID, items[1].BooksCount)
	}

	// Bangumi lookup must follow the exact same order (books_count DESC, then union).
	matches500, err := s.LookupSeriesByBangumiSubject(ctx, 500)
	if err != nil {
		t.Fatal(err)
	}
	if len(matches500) != 2 || matches500[0].SeriesID != "z-normal-full" || matches500[1].SeriesID != "a-union-short" {
		t.Fatalf("LookupSeriesByBangumiSubject(500) = %+v, want z-normal-full first", matches500)
	}
	matches600, err := s.LookupSeriesByBangumiSubject(ctx, 600)
	if err != nil {
		t.Fatal(err)
	}
	if len(matches600) != 2 || matches600[0].SeriesID != "z-union-tie" || matches600[1].SeriesID != "a-normal-tie" {
		t.Fatalf("LookupSeriesByBangumiSubject(600) = %+v, want z-union-tie first", matches600)
	}
}

func TestShelfCacheContinueReadingInvalidatedOnCommit(t *testing.T) {
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "shelf.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	lib := Library{ID: "library", Name: "Library", RootCID: "fixture", Enabled: true}
	if err := s.UpsertLibrary(ctx, lib); err != nil {
		t.Fatal(err)
	}
	insertCatalogSeries(t, s, lib.ID, "series", "Example", []catalogBookTime{{}, {}})
	q := BookQuery{Size: 8, Sort: "readProgress.readDate,desc", ReadStatus: []string{"IN_PROGRESS"}}
	count := func(n int64) {
		t.Helper()
		rows, total, err := s.BooksPage(ctx, q)
		if err != nil || total != n || int64(len(rows)) != n {
			t.Fatalf("continue reading = %v / %d / %v; want %d", rows, total, err, n)
		}
	}
	count(0)
	book := Book{ID: "series-book-a", SeriesID: "series"}
	page := 3
	complete := false
	if err := s.UpdateBookReadProgress(ctx, book, &complete, &page); err != nil {
		t.Fatal(err)
	}
	count(1)
	complete = true
	if err := s.UpdateBookReadProgress(ctx, book, &complete, &page); err != nil {
		t.Fatal(err)
	}
	count(0)
	complete = false
	if err := s.UpdateBookReadProgress(ctx, book, &complete, &page); err != nil {
		t.Fatal(err)
	}
	count(1)
	lib.Enabled = false
	if err := s.UpsertLibrary(ctx, lib); err != nil {
		t.Fatal(err)
	}
	count(0)
}

func TestGroupedShelfPagesMatchLiveQueries(t *testing.T) {
	ctx := t.Context()
	s, err := Open(filepath.Join(t.TempDir(), "grouped.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	for _, id := range []string{"lib-a", "lib-b"} {
		if err := s.UpsertLibrary(ctx, Library{ID: id, Name: id, RootCID: id, Enabled: true}); err != nil {
			t.Fatal(err)
		}
	}
	execV33(t, s, `WITH RECURSIVE nums(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM nums WHERE n<230)
INSERT INTO series(id,library_id,cid,name,relative_path,one_shot,books_count,created_at,updated_at,seen_scan_id,sort_created_at,sort_modified_at)
SELECT printf('s%03d',n), CASE WHEN n%5=0 THEN 'lib-b' ELSE 'lib-a' END, printf('c%03d',n),
 printf('%s %03d',CASE WHEN n%2=0 THEN 'alpha' ELSE 'Bravo' END,n%15), '', n%13=0, n%7,
 '2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','fixture',
 printf('2026-01-%02d',1+n%25), printf('2026-02-%02d',1+n%17) FROM nums`)
	execV33(t, s, `INSERT INTO series_metadata(series_id,bgm_subject_id,bgm_rank,bgm_score,title_sort,is_nsfw,updated_at)
SELECT id, CASE WHEN substr(id,2)%5=0 THEN substr(id,2)-1 ELSE substr(id,2) END,
 CASE WHEN substr(id,2)%3=0 THEN NULL ELSE substr(id,2)%11 END, substr(id,2)%9,
 CASE WHEN substr(id,2)%7=0 THEN 'bravo' WHEN substr(id,2)%7=1 THEN 'Alpha' ELSE '' END, substr(id,2)%9=0,''
FROM series WHERE substr(id,2)%4<>0`)
	for _, field := range []string{"lastModifiedDate", "createdDate", "bgmRank", "bgmScore", "metadata.titleSort"} {
		for _, direction := range []string{"asc", "desc"} {
			q := SeriesQuery{GroupBangumi: true, Sort: field + "," + direction}
			for _, libs := range [][]string{nil, {"lib-a"}} {
				q.LibraryIDs = libs
				for _, size := range []int{24, 48, 60, 96} {
					q.Size = size
					for _, page := range []int{0, 1, 2, 100} {
						q.Page = page
						got, total, err := s.SeriesPage(ctx, q)
						want, wantTotal, sqlErr := s.querySeriesPage(ctx, q)
						if err != nil || sqlErr != nil || total != wantTotal || !reflect.DeepEqual(got, want) {
							t.Fatalf("sort=%s library=%v size=%d page=%d: cached len/total %d/%d (%v), live %d/%d (%v); identical rows=%v",
								q.Sort, libs, size, page, len(got), total, err, len(want), wantTotal, sqlErr, reflect.DeepEqual(got, want))
						}
					}
				}
			}
		}
	}
	q := SeriesQuery{GroupBangumi: true, Sort: "bgmRank,desc", Search: "Bravo", LibraryIDs: []string{"lib-a"}, Size: 24}
	if rows, total, err := s.SeriesPage(ctx, q); err != nil || len(rows) != 24 || total <= 24 {
		t.Fatalf("filtered first page len/total %d/%d, err=%v", len(rows), total, err)
	} else {
		q.Page = 100
		if rows, n, err := s.SeriesPage(ctx, q); err != nil || len(rows) != 0 || n != total {
			t.Fatalf("filtered out-of-range len/total %d/%d, err=%v, want total %d", len(rows), n, err, total)
		}
	}
}

func TestGroupedShelfVisibilityAndSingleLibraryCounts(t *testing.T) {
	ctx := t.Context()
	s, err := Open(filepath.Join(t.TempDir(), "visibility.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	for _, id := range []string{"a", "b"} {
		if err := s.UpsertLibrary(ctx, Library{ID: id, Name: id, RootCID: id, Enabled: true}); err != nil {
			t.Fatal(err)
		}
		insertCatalogSeries(t, s, id, id+"-safe", id+"-safe", []catalogBookTime{{}})
		insertCatalogSeries(t, s, id, id+"-adult", id+"-adult", []catalogBookTime{{}})
	}
	execV33(t, s, `INSERT INTO series_metadata(series_id,bgm_subject_id,is_nsfw,updated_at)
VALUES('a-safe',23,0,''),('b-safe',23,0,''),('a-adult',24,1,''),('b-adult',25,1,'')`)
	limited := WithUserScope(ctx, UserScope{UserID: "limited", AllowedLibraryIDs: []string{"b"}})
	hidden := WithUserScope(ctx, UserScope{UserID: "hidden", AllLibraries: true, HiddenLibraries: map[string]struct{}{"a": {}}})
	adult := WithUserScope(ctx, UserScope{UserID: "adult", AllLibraries: true, AllowNSFW: true, ShowNSFW: true})
	noAccess := WithUserScope(ctx, UserScope{UserID: "none", AllowNSFW: true, ShowNSFW: true})
	deniedNSFW := WithUserScope(ctx, UserScope{UserID: "denied", AllLibraries: true, ShowNSFW: true})
	ratingOff := WithUserScope(ctx, UserScope{UserID: "off", AllLibraries: true, AllowNSFW: true})
	q := SeriesQuery{GroupBangumi: true, Size: 24, Sort: "metadata.titleSort,asc"}
	check := func(ctx context.Context, q SeriesQuery, want ...string) {
		t.Helper()
		rows, total, err := s.SeriesPage(ctx, q)
		var ids []string
		for _, row := range rows {
			ids = append(ids, row.ID)
		}
		if err != nil || !reflect.DeepEqual(ids, want) || total != int64(len(want)) {
			t.Fatalf("scope %s query %+v got %v/%d (%v), want %v", UserIDFromContext(ctx), q, ids, total, err, want)
		}
	}
	for range 2 {
		check(adult, q, "a-adult", "a-safe", "b-adult")
		check(hidden, q, "b-safe")
		check(limited, q, "b-safe")
		check(noAccess, q)
		check(deniedNSFW, q, "a-safe")
		check(ratingOff, q, "a-safe")
	}
	q.LibraryIDs = []string{"a"}
	check(limited, q)
	check(hidden, q, "a-safe") // Explicit access uses authorization even for a personally hidden library.
	q.GroupBangumi = false
	check(adult, q, "a-adult", "a-safe")
	check(deniedNSFW, q, "a-safe")
	q.NSFWMode = "only"
	check(adult, q, "a-adult")
	q.NSFWMode = ""
	q.Page = 1
	for _, tc := range []struct {
		ctx  context.Context
		want int64
	}{{adult, 2}, {deniedNSFW, 1}, {limited, 0}} {
		rows, total, err := s.SeriesPage(tc.ctx, q)
		if err != nil || len(rows) != 0 || total != tc.want {
			t.Fatalf("unmerged scope %s len/total %d/%d (%v), want total %d", UserIDFromContext(tc.ctx), len(rows), total, err, tc.want)
		}
	}
	key := `library-series-count:["all:0","a","exclude"]`
	entry, ok := s.shelf.items[key]
	if !ok || entry.value != int64(1) {
		t.Fatalf("single-library count cache entry = %+v, exists=%v", entry, ok)
	}
	insertCatalogSeries(t, s, "a", "a-new", "a-new", []catalogBookTime{{}})
	q.Page = 0
	check(deniedNSFW, q, "a-new", "a-safe")
	if updated := s.shelf.items[key]; updated.revision == entry.revision || updated.value != int64(2) {
		t.Fatalf("single-library count was not refreshed: %+v", updated)
	}
	q.GroupBangumi = true
	check(deniedNSFW, q, "a-new", "a-safe")
}

func TestGroupedShelfLRULimits(t *testing.T) {
	c := groupedShelfCache{}
	rev := shelfRevision{catalog: 1}
	for n := range groupedShelfMaxItems {
		c.put(strconv.Itoa(n), rev, []string{"series"})
	}
	if _, ok := c.get("0", rev); !ok {
		t.Fatal("expected oldest entry to remain at the 32-entry limit")
	}
	c.put("extra", rev, nil)
	if c.order.Len() != groupedShelfMaxItems || c.items["1"] != nil || c.items["0"] == nil {
		t.Fatal("entry limit did not evict the least recently used entry")
	}
	if _, ok := c.get("0", shelfRevision{catalog: 2}); ok {
		t.Fatal("stale revision hit")
	}
	c = groupedShelfCache{}
	big := []string{strings.Repeat("x", groupedShelfMaxBytes/2)}
	c.put("first", rev, big)
	c.put("second", rev, big)
	if c.order.Len() != 1 || c.items["first"] != nil || c.items["second"] == nil || c.bytes > groupedShelfMaxBytes {
		t.Fatalf("byte limit len=%d bytes=%d", c.order.Len(), c.bytes)
	}
	c.put("oversized", rev, []string{strings.Repeat("z", groupedShelfMaxBytes)})
	if c.items["oversized"] != nil || c.items["second"] == nil {
		t.Fatal("oversized entry should leave the bounded cache intact")
	}
}

func TestWarmShelfPreloadsFirst16TopLevelLibraries(t *testing.T) {
	ctx := t.Context()
	s, err := Open(filepath.Join(t.TempDir(), "warm.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	for n := range 18 {
		id := fmt.Sprintf("lib-%02d", n)
		name := fmt.Sprintf("Library %02d", 17-n)
		if err := s.UpsertLibrary(ctx, Library{ID: id, Name: name, RootCID: id, Enabled: true}); err != nil {
			t.Fatal(err)
		}
	}
	s.warmShelfQueries(ctx, true)
	rev, err := s.shelfRevision(ctx, false)
	if err != nil {
		t.Fatal(err)
	}
	for n := range 18 {
		id := fmt.Sprintf("lib-%02d", n)
		_, groupHit := s.shelf.grouped.get(fmt.Sprintf(`grouped-series:["all:0",%q,"lastmodifieddate,desc"]`, id), rev)
		count, countHit := s.shelf.items[fmt.Sprintf(`library-series-count:["all:0",%q,"exclude"]`, id)]
		if groupHit != (n >= 2) || countHit != (n >= 2) || (countHit && count.revision != rev) {
			t.Fatalf("library %s: grouped=%v, count=%+v/%v", id, groupHit, count, countHit)
		}
	}
	if _, ok := s.shelf.grouped.get(`grouped-series:["all:0","","lastmodifieddate,desc"]`, rev); !ok {
		t.Fatal("all-library grouped browsing was not warmed")
	}
}

func TestShelfCacheDynamicPageSizesAndWarmup(t *testing.T) {
	ctx := t.Context()
	s, err := Open(filepath.Join(t.TempDir(), "dynamic-sizes.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()

	for n := range 18 {
		id := fmt.Sprintf("lib-%02d", n)
		name := fmt.Sprintf("Library %02d", 17-n)
		if err := s.UpsertLibrary(ctx, Library{ID: id, Name: name, RootCID: id, Enabled: true}); err != nil {
			t.Fatal(err)
		}
	}
	insertCatalogSeries(t, s, "lib-17", "s1", "Series 1", []catalogBookTime{{modified: "2026-01-01T00:00:00Z"}})
	insertCatalogSeries(t, s, "lib-17", "s2", "Series 2", []catalogBookTime{{modified: "2026-01-02T00:00:00Z"}})

	// Ungrouped first-page queries for any dynamic size in [6, 80] must cache.
	for _, size := range []int{6, 28, 35, 42, 56, 80} {
		q := SeriesQuery{Size: size, Sort: "lastModifiedDate,desc"}
		items, total, err := s.SeriesPage(ctx, q)
		if err != nil || total != 2 || len(items) != 2 {
			t.Fatalf("SeriesPage(size=%d): len=%d total=%d err=%v", size, len(items), total, err)
		}
		key := fmt.Sprintf(`series:["lastmodifieddate,desc","",%d]|v=all:0`, size)
		s.shelf.mu.Lock()
		entry, ok := s.shelf.items[key]
		s.shelf.mu.Unlock()
		if !ok {
			t.Fatalf("expected shelf cache entry for size=%d (key=%s)", size, key)
		}
		// Sentinel verifies the second call returns from cache.
		s.shelf.mu.Lock()
		s.shelf.items[key] = shelfCacheEntry{entry.revision, seriesPageResult{items: items[:1], total: 99}}
		s.shelf.mu.Unlock()
		cachedItems, cachedTotal, err := s.SeriesPage(ctx, q)
		if err != nil || cachedTotal != 99 || len(cachedItems) != 1 {
			t.Fatalf("SeriesPage(size=%d) did not hit shelf cache: len=%d total=%d err=%v", size, len(cachedItems), cachedTotal, err)
		}
		s.shelf.mu.Lock()
		s.shelf.items[key] = entry
		s.shelf.mu.Unlock()
	}

	// Sizes outside [6, 80] bypass shelf cache.
	for _, size := range []int{5, 81} {
		q := SeriesQuery{Size: size, Sort: "lastModifiedDate,desc"}
		if _, _, err := s.SeriesPage(ctx, q); err != nil {
			t.Fatalf("SeriesPage(size=%d): %v", size, err)
		}
		key := fmt.Sprintf(`series:["lastmodifieddate,desc","",%d]|v=all:0`, size)
		s.shelf.mu.Lock()
		_, ok := s.shelf.items[key]
		s.shelf.mu.Unlock()
		if ok {
			t.Fatalf("unexpected shelf cache entry for out-of-range size=%d", size)
		}
	}

	// Clear cache and run full warmShelfQueries across 18 libraries: must warm both
	// Size: 36 and Size: 35 across top 16 libraries + global sorts without evicting.
	s.shelf.mu.Lock()
	clear(s.shelf.items)
	s.shelf.mu.Unlock()

	s.warmShelfQueries(ctx, true)
	rev, err := s.shelfRevision(ctx, false)
	if err != nil {
		t.Fatal(err)
	}

	s.shelf.mu.Lock()
	defer s.shelf.mu.Unlock()
	if len(s.shelf.items) >= 192 {
		t.Fatalf("warmShelfQueries exceeded 192-item cap: got %d", len(s.shelf.items))
	}
	for n := range 18 {
		id := fmt.Sprintf("lib-%02d", n)
		wantWarm := n >= 2
		for _, size := range []int{36, 35} {
			key := fmt.Sprintf(`series:["lastmodifieddate,desc",%q,%d]|v=all:0`, id, size)
			entry, ok := s.shelf.items[key]
			if ok != wantWarm || (ok && entry.revision != rev) {
				t.Fatalf("library %s size=%d: hit=%v revMatch=%v, wantWarm=%v", id, size, ok, ok && entry.revision == rev, wantWarm)
			}
		}
		countKey := fmt.Sprintf(`library-series-count:["all:0",%q,"exclude"]`, id)
		entry, ok := s.shelf.items[countKey]
		if ok != wantWarm || (ok && entry.revision != rev) {
			t.Fatalf("library %s count: hit=%v revMatch=%v, wantWarm=%v", id, ok, ok && entry.revision == rev, wantWarm)
		}
	}
	for _, wantKey := range []string{
		`series:["lastmodifieddate,desc","",36]|v=all:0`,
		`series:["lastmodifieddate,desc","",35]|v=all:0`,
		`series:["bgmrank,asc","",36]|v=all:0`,
		`series:["bgmrank,asc","",35]|v=all:0`,
	} {
		entry, ok := s.shelf.items[wantKey]
		if !ok || entry.revision != rev {
			t.Fatalf("missing or stale global warmup key %s: hit=%v", wantKey, ok)
		}
	}
}
