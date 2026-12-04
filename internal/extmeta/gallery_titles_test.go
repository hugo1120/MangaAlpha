package extmeta

import (
	"bytes"
	"compress/gzip"
	"database/sql"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/xJogger/fake-komga-115/internal/bangumi"
	"github.com/xJogger/fake-komga-115/internal/database"
)

func TestGalleryDisplayTitles(t *testing.T) {
	const raw = "(C104) [Circle (Author)] Long Romaji | 中文译名 [Chinese] [某某汉化组] [DL版]"
	const jpn = "(C104) [社团 (作者)] 中文译名 [中国翻訳] [汉化组]"
	const local = "[作者] 已经是中文的书名"
	tests := []struct {
		name, mode, local, raw, jpn, want string
		chinese                           bool
	}{
		{name: "dual language", raw: raw, want: "中文译名"},
		{name: "second column", raw: "Long Romaji", jpn: jpn, want: "中文译名"},
		{name: "fullwidth", raw: "（COMIC1☆24）【圈名】日本語です｜中文译名【中国語】【翻译组】", want: "中文译名"},
		{name: "Han in first column", raw: "中文译名", jpn: "日本語の見出し", want: "中文译名"},
		{name: "round volume", raw: "[Author] Title (2) [Chinese]", want: "Title (2)"},
		{name: "Han volume", jpn: "[社团 (作者)] 某某系列 第2話 [中国翻訳]", want: "某某系列 第2話"},
		{name: "bracket volume", raw: "[Author] Title [01-05] [Chinese]", want: "Title [01-05]"},
		{name: "bracket subtitle", raw: "Title [Short Story] [Chinese] [Uncensored]", want: "Title [Short Story]"},
		{name: "only bracket", raw: "【书名】", want: "书名"},
		{name: "only bracket followed by language", raw: "【书名】 [Chinese]", want: "书名"},
		{name: "Japanese fallback", raw: "Long Romaji", jpn: "[Author] 本の話 [Digital]", want: "本の話"},
		{name: "trimmed multi-column fallback", raw: "[Author] Romaji Title | 日本語タイトル [Digital]", want: "Romaji Title"},
		{name: "trimmed fullwidth multi-column fallback", raw: "[Author] Romaji Title ｜ 日本語タイトル [Digital]", want: "Romaji Title"},
		{name: "local Chinese", local: local, raw: "[Foreign Author] Foreign Title [Digital]", jpn: "[Foreign Artist] 日本語の題名", want: local},
		{name: "prefers explicit language tag", local: local, raw: "Foreign Title", jpn: "スパイ×家族", want: "スパイ×家族", chinese: true},
		{name: "original Japanese", mode: "jpn_raw", local: local, raw: raw, jpn: jpn, want: jpn},
		{name: "original Japanese fallback", mode: "jpn_raw", local: local, raw: raw, want: raw},
		{name: "original English", mode: "en_raw", local: local, raw: raw, jpn: jpn, want: raw},
		{name: "original English fallback", mode: "en_raw", local: local, jpn: jpn, want: jpn},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			title, aliases := galleryDisplayTitles(tt.mode, tt.local, tt.raw, tt.jpn, tt.chinese)
			if title != tt.want {
				t.Fatalf("title = %q, want %q", title, tt.want)
			}
			for _, raw := range []string{tt.raw, tt.jpn} {
				if raw != "" && raw != title && !slices.ContainsFunc(aliases, func(alt database.AlternateTitle) bool { return alt.Title == raw }) {
					t.Errorf("missing complete original %q in %+v", raw, aliases)
				}
			}
			if tt.name == "local Chinese" && !slices.Contains(aliases, database.AlternateTitle{Title: "日本語の題名"}) {
				t.Errorf("missing projected foreign alias in %+v", aliases)
			}
		})
	}
}

func TestGalleryVersionTiesPreferChineseAfterActiveAndAuthor(t *testing.T) {
	raw := &galleryMatch{active: true, authorMatched: true, rating: 5, gid: 2}
	zh := &galleryMatch{active: true, authorMatched: true, chinese: true, rating: 1, gid: 1}
	if compareGalleryVersions(zh, raw) >= 0 {
		t.Fatal("Chinese version lost to rating")
	}
	zh.authorMatched = false
	if compareGalleryVersions(zh, raw) <= 0 {
		t.Fatal("Chinese version beat author match")
	}
	zh.authorMatched, zh.active = true, false
	if compareGalleryVersions(zh, raw) <= 0 {
		t.Fatal("Chinese version beat an active version")
	}
}

func TestGalleryUpgradeRefreshesBindingsLocksChainAndUnionOnce(t *testing.T) {
	ctx := t.Context()
	store, manager, root := newTestManager(t, ManagerOptions{})
	seedMetadataLibrary(t, store, "main", true)
	seedMetadataLibrary(t, store, "hidden", false)
	seedMetadataLibrary(t, store, "union-fixture", true)
	seedMetadataLibrary(t, store, "hidden-union", false)
	// Attach materialized union projections directly to exercise refresh without a scan.
	execManagerFixture(t, store.DB(), "UPDATE libraries SET provider_type='union' WHERE id IN ('union-fixture','hidden-union')")
	const raw = "(C104) [Fixture Studio (Fixture Artist)] Long Roman Name | 中文译名 [Chinese] [某某汉化组] [DL版]"
	upstream := filepath.Join(root, "fixture-gallery.sqlite")
	src := addManagerSource(t, manager, database.MetadataSource{
		Kind: KindOfflineSQLite, SchemaType: SchemaGalleryV1, Name: "Temporarily unavailable gallery",
		TagDisplayMode: "raw",
	})
	for _, id := range []string{"auto", "mapping", "manual", "agent", "legacy", "locked", "bangumi-winner", "fallback", "local", "union-member", "direct-member", "high-offline"} {
		name := "Fixture " + id
		if id == "local" {
			name = "[本地作者] 已经是中文的书名"
		}
		seedMetadataSeries(t, store, id, "main", name)
		origin, entry := id, "101"
		if id == "legacy" {
			origin = ""
		}
		if id == "local" {
			entry = "102"
		}
		execManagerFixture(t, store.DB(), `
INSERT INTO series_metadata(series_id,title,title_sort,alternate_titles_json,ext_source_id,ext_entry_id,match_origin,updated_at)
VALUES(?,?,'Old sort','[{"label":"another source","title":"External Alias"}]',?,?,?,?)`, id, raw, src.ID, entry, origin, timestamp())
		if id != "legacy" {
			if err := store.UpsertSeriesSourceBindings(ctx, []database.SeriesSourceBinding{
				{SeriesID: id, SourceID: src.ID, EntryID: entry, MatchOrigin: origin},
			}); err != nil {
				t.Fatal(err)
			}
		}
	}
	other, err := store.CreateMetadataSource(ctx, database.MetadataSource{
		Kind: KindOfflineSQLite, SchemaType: SchemaKomgaSQLiteV1, Name: "Earlier offline", Enabled: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SetLibraryMetadataSources(ctx, "main", []string{TargetSourceBangumi, other.ID, src.ID}); err != nil {
		t.Fatal(err)
	}
	execManagerFixture(t, store.DB(), "UPDATE series_metadata SET title='Bangumi Title',bgm_subject_id=42 WHERE series_id='bangumi-winner'")
	execManagerFixture(t, store.DB(), "UPDATE series_metadata SET title='Other Source Title',ext_source_id=? WHERE series_id='high-offline'", other.ID)
	execManagerFixture(t, store.DB(), "UPDATE series_metadata SET title='Locked Title',title_lock=1,title_sort_lock=1,alternate_titles_lock=1 WHERE series_id='locked'")
	for _, id := range []string{"union-inherited", "union-bound", "union-independent"} {
		seedMetadataSeries(t, store, id, "union-fixture", "Union "+id)
		execManagerFixture(t, store.DB(), "INSERT INTO series_metadata(series_id,title,title_sort,updated_at) VALUES(?,?,'Old sort',?)",
			id, raw, timestamp())
	}
	execManagerFixture(t, store.DB(), `
INSERT INTO union_series_sources(union_series_id,priority,source_series_id,source_library_id)
VALUES('union-inherited',0,'union-member','main'),('union-independent',0,'direct-member','main')`)
	execManagerFixture(t, store.DB(), "UPDATE series_metadata SET title='Union Independent Title',bgm_subject_id=82 WHERE series_id='union-independent'")
	if err := store.UpsertSeriesSourceBindings(ctx, []database.SeriesSourceBinding{
		{SeriesID: "union-bound", SourceID: src.ID, EntryID: "101", MatchOrigin: "manual"},
	}); err != nil {
		t.Fatal(err)
	}
	seedMetadataSeries(t, store, "hidden-series", "hidden", "Hidden series")
	seedMetadataSeries(t, store, "hidden-inherited", "hidden-union", "Hidden union series")
	execManagerFixture(t, store.DB(), `
INSERT INTO series_metadata(series_id,title,ext_source_id,ext_entry_id,updated_at)
VALUES('hidden-series',?,?,'101',?),('hidden-inherited',?,'','',?);
INSERT INTO union_series_sources(union_series_id,priority,source_series_id,source_library_id)
VALUES('hidden-inherited',0,'union-member','main')`, raw, src.ID, timestamp(), raw, timestamp())

	manager.StartGalleryMaintenance()
	waitForManager(t, func() bool {
		pending, _ := store.GetSetting(ctx, galleryTitleRefreshKey)
		return strings.Contains(pending, src.ID)
	})
	if meta := readMetadata(t, store, "auto"); meta.Title != raw {
		t.Fatalf("unready source modified title: %q", meta.Title)
	}
	createManagerGallery(t, upstream, raw)
	upstreamDB, err := sql.Open("sqlite", upstream)
	if err != nil {
		t.Fatal(err)
	}
	execManagerFixture(t, upstreamDB, "UPDATE gallery SET title='[Foreign Artist] A Foreign Work [Digital]',title_jpn='外国の題名',category='Non-H' WHERE gid=102")
	if err := upstreamDB.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.UpdateSourceConfig(ctx, src.ID, SourceConfig{LocalPath: &upstream}); err != nil {
		t.Fatal(err)
	}
	syncManagerFixture(t, manager, src, false, "success")
	waitForManager(t, func() bool {
		pending, _ := store.GetSetting(ctx, galleryTitleRefreshKey)
		return pending == "[]"
	})

	wantTitles := map[string]string{
		"auto": "中文译名", "mapping": "中文译名", "manual": "中文译名", "agent": "中文译名", "legacy": "中文译名",
		"locked": "Locked Title", "bangumi-winner": "Bangumi Title", "fallback": "中文译名",
		"local": "[本地作者] 已经是中文的书名", "union-bound": "中文译名", "union-inherited": "中文译名",
		"union-independent": "Union Independent Title", "high-offline": "Other Source Title",
	}
	for id, title := range wantTitles {
		meta := readMetadata(t, store, id)
		if meta.Title != title {
			t.Errorf("%s title = %q, want %q", id, meta.Title, title)
		}
		if id != "locked" && id != "bangumi-winner" && id != "high-offline" && id != "union-independent" && meta.TitleSort != title {
			t.Errorf("%s sort = %q, want %q", id, meta.TitleSort, title)
		}
		if id == "bangumi-winner" || id == "locked" || id == "high-offline" {
			if meta.TitleSort != "Old sort" {
				t.Errorf("%s sort was overwritten: %q", id, meta.TitleSort)
			}
		}
	}
	for _, id := range []string{"hidden-series", "hidden-inherited"} {
		if meta := readMetadata(t, store, id); meta.Title != raw || len(meta.AlternateTitles) != 0 {
			t.Errorf("upgrade modified hidden series %s: %+v", id, meta)
		}
	}
	execManagerFixture(t, store.DB(), "UPDATE libraries SET enabled=1 WHERE id IN ('hidden','hidden-union')")
	manager.RefreshGalleryTitlesAsync()
	waitForManager(t, func() bool {
		return readMetadata(t, store, "hidden-series").Title == "中文译名" &&
			readMetadata(t, store, "hidden-inherited").Title == "中文译名"
	})
	for _, query := range []string{"A Foreign Work", "Foreign Artist", "已经是中文的书名", "Fixture Artist"} {
		items, total, err := store.SeriesPage(ctx, database.SeriesQuery{Search: query})
		if err != nil || total == 0 || len(items) == 0 {
			t.Errorf("FTS query %q = %d, %v", query, total, err)
		}
	}
	for _, origin := range []string{"auto", "mapping", "manual", "agent"} {
		meta := readMetadata(t, store, origin)
		if meta.MatchOrigin != origin || !slices.ContainsFunc(meta.AlternateTitles, func(alt database.AlternateTitle) bool { return alt.Title == raw }) ||
			!slices.Contains(meta.AlternateTitles, database.AlternateTitle{Label: "another source", Title: "External Alias"}) {
			t.Errorf("%s origin or aliases changed unexpectedly: %s, %+v", origin, meta.MatchOrigin, meta.AlternateTitles)
		}
	}

	manager.Close()
	execManagerFixture(t, store.DB(), "UPDATE series_metadata SET title='Edited after upgrade' WHERE series_id='auto'")
	restarted, err := NewManager(store, nil, nil, root, nil, ManagerOptions{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(restarted.Close)
	if err := restarted.runGalleryMaintenance(ctx); err != nil {
		t.Fatal(err)
	}
	if meta := readMetadata(t, store, "auto"); meta.Title != "Edited after upgrade" {
		t.Fatalf("restart repeated the completed upgrade: %q", meta.Title)
	}
	restarted.StartGalleryMaintenance()
	if _, err := restarted.RefreshGalleryTitles(ctx, GalleryTitleRefreshOptions{SourceID: "missing-source"}); !errors.Is(err, sql.ErrNoRows) {
		t.Errorf("missing source refresh = %v", err)
	}
	rawMode := "en_raw"
	if _, err := restarted.UpdateSourceConfig(ctx, src.ID, SourceConfig{TitleMode: &rawMode}); err != nil {
		t.Fatal(err)
	}
	waitForManager(t, func() bool { return readMetadata(t, store, "manual").Title == raw })
	if meta := readMetadata(t, store, "bangumi-winner"); meta.Title != "Bangumi Title" {
		t.Fatalf("policy refresh changed Bangumi title: %q", meta.Title)
	}
}

func TestGalleryRepositorySyncBundlesDictionary(t *testing.T) {
	ctx := t.Context()
	var galleryBytes []byte
	var dictDownloads atomic.Int32
	var dictUnavailable atomic.Bool
	const dictionary = `{"data":[{"namespace":"topic","data":{"glasses":{"name":"眼镜"}}}]}`
	client := &http.Client{Transport: managerTransport(func(r *http.Request) (*http.Response, error) {
		switch r.URL.Path {
		case "/repo.json":
			return managerResponse(r, http.StatusOK, strings.NewReader(`{
"schema":"mangaalpha-repo-v1","name":"Fixture Market","sources":[
 {"id":"gallery-nightly","kind":"offline_sqlite","schema":"gallery_v1","name":"Fixture Gallery","downloadUrl":"https://source.example.test/gallery.sqlite","defaultTagDictId":"tag-dict-zh-cn"},
 {"id":"tag-dict-zh-cn","kind":"tag_dictionary","schema":"tag_translation_text_v1","name":"Fixture dictionary","downloadUrl":"https://source.example.test/dictionary.json"}
]}`)), nil
		case "/gallery.sqlite":
			return managerResponse(r, http.StatusOK, bytes.NewReader(galleryBytes)), nil
		case "/dictionary.json":
			dictDownloads.Add(1)
			if dictUnavailable.Load() {
				return nil, errors.New("fixture offline")
			}
			return managerResponse(r, http.StatusOK, strings.NewReader(dictionary)), nil
		default:
			return nil, errors.New("unexpected fixture request")
		}
	})}
	store, manager, root := newTestManager(t, ManagerOptions{HTTPClient: client})
	file := filepath.Join(root, "gallery.sqlite")
	createManagerGallery(t, file, "(C104) [Author] 中文名 [Chinese]")
	var err error
	galleryBytes, err = os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := manager.SubscribeRepo(ctx, "https://source.example.test/repo.json"); err != nil {
		t.Fatal(err)
	}
	offlines, err := store.ListMetadataSources(ctx, KindOfflineSQLite)
	if err != nil || len(offlines) != 1 || offlines[0].TagDictSourceID == "" {
		t.Fatalf("community gallery or dictionary reference missing: %+v, %v", offlines, err)
	}
	src := offlines[0]
	syncManagerFixture(t, manager, src, false, "success")
	waitForManager(t, func() bool {
		dict, _ := store.GetMetadataSource(ctx, src.TagDictSourceID)
		return dict.Enabled && dict.Ready && dict.AutoUpdate == "weekly"
	})
	if dictDownloads.Load() != 1 {
		t.Fatalf("dictionary downloads = %d, want 1", dictDownloads.Load())
	}
	seedMetadataLibrary(t, store, "main", true)
	seedMetadataSeries(t, store, "series", "main", "Fixture")
	candidates, err := manager.SearchCandidates(ctx, "series", src.ID, "101")
	if err != nil || len(candidates.Candidates.([]*Entry)) != 1 {
		t.Fatalf("search candidates: %+v, %v", candidates, err)
	}
	hit := candidates.Candidates.([]*Entry)[0]
	if hit.DisplayTitle != "中文名" || hit.Title == hit.DisplayTitle {
		t.Fatalf("incorrect gallery candidate: %+v", hit)
	}
	meta, err := manager.BindSeriesExternal(ctx, "series", src.ID, "101", "agent")
	if err != nil || meta.Title != "中文名" || !slices.Contains(meta.Tags, "眼镜") {
		t.Fatalf("linked dictionary not used: %+v, %v", meta, err)
	}
	dictUnavailable.Store(true)
	syncManagerFixture(t, manager, src, true, "success")
	waitForManager(t, func() bool {
		dict, _ := store.GetMetadataSource(ctx, src.TagDictSourceID)
		return dict.LastError != ""
	})
	saved, err := store.GetMetadataSource(ctx, src.ID)
	if err != nil || !saved.Ready || saved.LastError != "" {
		t.Fatalf("dictionary failure invalidated published gallery: %+v, %v", saved, err)
	}
	disabled := false
	if _, err := manager.UpdateSourceConfig(ctx, src.ID, SourceConfig{Enabled: &disabled}); err != nil {
		t.Fatal(err)
	}
	dict, err := store.GetMetadataSource(ctx, src.TagDictSourceID)
	if err != nil || dict.Enabled {
		t.Fatalf("exclusive dictionary remained enabled: %+v, %v", dict, err)
	}
	if err := manager.DeleteSource(ctx, src.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := store.GetMetadataSource(ctx, dict.ID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("exclusive dictionary survived deletion: %v", err)
	}
}

func TestGalleryUploadedSQLiteDefaultsAndHotLoadsGzipDictionary(t *testing.T) {
	ctx := t.Context()
	client := &http.Client{Transport: managerTransport(func(r *http.Request) (*http.Response, error) {
		return nil, errors.New("fixture offline")
	})}
	store, manager, root := newTestManager(t, ManagerOptions{HTTPClient: client})
	file := filepath.Join(root, "gallery.sqlite")
	createManagerGallery(t, file, "Fixture Work")
	archive, err := os.Open(file)
	if err != nil {
		t.Fatal(err)
	}
	defer archive.Close()
	name := "Uploaded gallery"
	src, err := manager.ImportConfiguredSQLite(ctx, "", "fixture.sqlite", archive, SourceConfig{Name: &name}, nil)
	if err != nil || !src.Ready || src.TagDictSourceID == "" {
		t.Fatalf("uploaded gallery missing its default dictionary: %+v, %v", src, err)
	}
	var gz bytes.Buffer
	writer := gzip.NewWriter(&gz)
	if _, err := writer.Write([]byte(`{"data":[{"namespace":"topic","data":{"glasses":{"name":"本地眼镜"}}}]}`)); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	dict, err := manager.UploadGalleryDictionary(ctx, src.ID, &gz)
	if err != nil || !dict.Ready || dict.ID != src.TagDictSourceID || dict.AutoUpdate != "weekly" {
		t.Fatalf("dictionary upload = %+v, %v", dict, err)
	}
	seedMetadataLibrary(t, store, "main", true)
	seedMetadataSeries(t, store, "series", "main", "Fixture Work")
	meta, err := manager.BindSeriesExternal(ctx, "series", src.ID, "101", "manual")
	if err != nil || !slices.Contains(meta.Tags, "本地眼镜") {
		t.Fatalf("uploaded dictionary did not hot-load: %+v, %v", meta.Tags, err)
	}
	manager.Close()
	restarted, err := NewManager(store, nil, nil, root, nil, ManagerOptions{HTTPClient: client})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(restarted.Close)
	meta, err = restarted.BindSeriesExternal(ctx, "series", src.ID, "101", "manual")
	if err != nil || !slices.Contains(meta.Tags, "本地眼镜") {
		t.Fatalf("uploaded dictionary was not restored: %+v, %v", meta.Tags, err)
	}
	second := addManagerSource(t, restarted, database.MetadataSource{Kind: KindOfflineSQLite, Name: "Second gallery", LocalPath: file})
	if second.TagDictSourceID != dict.ID {
		t.Fatalf("did not reuse the ready uploaded dictionary: %+v", second)
	}
	if err := restarted.DeleteSource(ctx, src.ID); err != nil {
		t.Fatal(err)
	}
	if shared, err := store.GetMetadataSource(ctx, dict.ID); err != nil || !shared.Ready || !shared.Enabled {
		t.Fatalf("deletion removed a shared dictionary: %+v, %v", shared, err)
	}
}

func TestGalleryRefreshPreservesBangumiTitleOwnership(t *testing.T) {
	ctx := t.Context()
	store, manager, root := newTestManager(t, ManagerOptions{})
	seedMetadataLibrary(t, store, "main", true)
	const english, japanese = "Romaji Title", "日本語タイトル"
	upstream := filepath.Join(root, "gallery.sqlite")
	createManagerGallery(t, upstream, english)
	db, err := sql.Open("sqlite", upstream)
	if err != nil {
		t.Fatal(err)
	}
	execManagerFixture(t, db, "UPDATE gallery SET title_jpn=? WHERE gid=101", japanese)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	src := addManagerSource(t, manager, database.MetadataSource{
		Kind: KindOfflineSQLite, Name: "Gallery", LocalPath: upstream, TagDisplayMode: "raw", TitleMode: "jpn_raw",
	})
	syncManagerFixture(t, manager, src, false, "success")
	if err := store.SetLibraryMetadataSources(ctx, "main", []string{TargetSourceBangumi, src.ID}); err != nil {
		t.Fatal(err)
	}
	bgm, err := bangumi.NewService(store, filepath.Join(root, "bangumi"), slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = bgm.Close() })
	bgm.SetAPITransportForTest(managerTransport(func(r *http.Request) (*http.Response, error) {
		return managerResponse(r, http.StatusOK, strings.NewReader(`{"id":42,"type":1,"name":"日本語タイトル","name_cn":"","nsfw":false}`)), nil
	}))

	for _, id := range []string{"gallery", "bangumi", "bangumi-rebind", "legacy-bangumi", "manual-title", "unattributed", "other-recorded-owner"} {
		seedMetadataSeries(t, store, id, "main", "Series "+id)
		if id != "bangumi" && id != "legacy-bangumi" {
			meta, err := manager.BindSeriesExternal(ctx, id, src.ID, "101", "manual")
			if err != nil || meta.Title != japanese {
				t.Fatalf("gallery bind %s: %q, %v", id, meta.Title, err)
			}
		}
		series, err := store.SeriesByIDAny(ctx, id, false)
		if err != nil {
			t.Fatal(err)
		}
		var wantProjection string
		switch id {
		case "gallery":
			wantProjection = src.ID + "\n" + japanese
			summary := "An unrelated edit"
			if _, err := store.PatchSeriesMetadata(ctx, series, database.SeriesMetadataPatch{Summary: &summary}); err != nil {
				t.Fatal(err)
			}
		case "bangumi", "bangumi-rebind":
			meta, err := bgm.BindSubjectWithOrigin(ctx, series, 42, "manual")
			if err != nil || meta.Title != japanese {
				t.Fatalf("Bangumi bind %s: %q, %v", id, meta.Title, err)
			}
			wantProjection = "bangumi\n" + japanese
		case "legacy-bangumi":
			execManagerFixture(t, store.DB(), `
INSERT INTO series_metadata(series_id,title,title_sort,bgm_subject_id,updated_at)
VALUES(?,?,?,42,?)`, id, japanese, japanese, timestamp())
		case "manual-title":
			title := japanese
			if _, err := store.PatchSeriesMetadata(ctx, series, database.SeriesMetadataPatch{Title: &title}); err != nil {
				t.Fatal(err)
			}
			execManagerFixture(t, store.DB(), "UPDATE series_metadata SET bgm_subject_id=42 WHERE series_id=?", id)
		case "unattributed":
			if _, err := store.ApplyScrapedMetadata(ctx, series, database.ScrapedMetadata{Title: japanese}); err != nil {
				t.Fatal(err)
			}
			execManagerFixture(t, store.DB(), "UPDATE series_metadata SET bgm_subject_id=42 WHERE series_id=?", id)
		case "other-recorded-owner":
			if _, err := store.ApplyScrapedMetadata(ctx, series, database.ScrapedMetadata{Title: japanese, TitleSourceID: "fixture-source"}); err != nil {
				t.Fatal(err)
			}
			wantProjection = "fixture-source\n" + japanese
		}
		if err := store.UpsertSeriesSourceBindings(ctx, []database.SeriesSourceBinding{
			{SeriesID: id, SourceID: src.ID, EntryID: "101", MatchOrigin: "manual"},
		}); err != nil {
			t.Fatal(err)
		}
		var projection string
		if err := store.DB().QueryRowContext(ctx, "SELECT title_source_projection FROM series_metadata WHERE series_id=?", id).Scan(&projection); err != nil || projection != wantProjection {
			t.Fatalf("projection for %s = %q, %v, want %q", id, projection, err, wantProjection)
		}
	}
	en := "en_raw"
	if _, err := manager.UpdateSourceConfig(ctx, src.ID, SourceConfig{TitleMode: &en}); err != nil {
		t.Fatal(err)
	}
	waitForManager(t, func() bool {
		policies, _ := store.GalleryTitlePolicies(ctx)
		return len(policies) == 0 && readMetadata(t, store, "gallery").Title == english
	})
	for _, id := range []string{"bangumi", "bangumi-rebind", "legacy-bangumi", "manual-title", "unattributed", "other-recorded-owner"} {
		if meta := readMetadata(t, store, id); meta.Title != japanese {
			t.Errorf("refresh overwrote %s title: %q", id, meta.Title)
		}
	}
}

func TestGalleryDisableAndDeletePreserveBorrowedDictionaries(t *testing.T) {
	ctx := t.Context()
	store, manager, _ := newTestManager(t, ManagerOptions{})
	repo, err := store.UpsertMetadataRepo(ctx, database.MetadataRepo{Name: "Fixture market", URL: "https://meta.example.test/repo.json"})
	if err != nil {
		t.Fatal(err)
	}
	for _, source := range []database.MetadataSource{
		{RepoID: repo.ID, SourceKey: defaultGalleryDictionaryID, Name: "Repository dictionary"},
		{Name: "Independent dictionary"},
		{SourceKey: defaultGalleryDictionaryID, LocalPath: "/metadata/local-tags.json", Name: "Local override"},
	} {
		t.Run(source.Name, func(t *testing.T) {
			source.Kind, source.Enabled, source.Ready = KindTagDictionary, true, true
			dict, err := store.CreateMetadataSource(ctx, source)
			if err != nil {
				t.Fatal(err)
			}
			gallery := addManagerSource(t, manager, database.MetadataSource{
				Kind: KindOfflineSQLite, SchemaType: SchemaGalleryV1, Name: "Local gallery", TagDictSourceID: dict.ID, TagDisplayMode: "raw",
			})
			disabled := false
			if _, err := manager.UpdateSourceConfig(ctx, gallery.ID, SourceConfig{Enabled: &disabled}); err != nil {
				t.Fatal(err)
			}
			assertDictionary := func() {
				t.Helper()
				got, err := store.GetMetadataSource(ctx, dict.ID)
				if err != nil || !got.Enabled || !got.Ready || got.RepoID != dict.RepoID {
					t.Fatalf("borrowed dictionary changed: %+v, %v", got, err)
				}
			}
			assertDictionary()
			if err := manager.DeleteSource(ctx, gallery.ID); err != nil {
				t.Fatal(err)
			}
			assertDictionary()
		})
	}
}

func TestGalleryRepoDeletionProtectsBorrowedAndActiveDictionaries(t *testing.T) {
	ctx := t.Context()
	store, manager, _ := newTestManager(t, ManagerOptions{})
	createRepo := func(name string) database.MetadataRepo {
		t.Helper()
		repo, err := store.UpsertMetadataRepo(ctx, database.MetadataRepo{Name: name, URL: "https://meta.example.test/" + name + ".json"})
		if err != nil {
			t.Fatal(err)
		}
		return repo
	}
	repoA, repoB := createRepo("first"), createRepo("second")
	createSource := func(src database.MetadataSource) database.MetadataSource {
		t.Helper()
		src, err := store.CreateMetadataSource(ctx, src)
		if err != nil {
			t.Fatal(err)
		}
		return src
	}
	borrowed := createSource(database.MetadataSource{
		RepoID: repoB.ID, SourceKey: defaultGalleryDictionaryID, Kind: KindTagDictionary, Name: "Borrowed", Enabled: true, Ready: true,
	})
	automatic := createSource(database.MetadataSource{
		SourceKey: defaultGalleryDictionaryID, Kind: KindTagDictionary, Name: "Default", Enabled: true,
	})
	for _, dict := range []database.MetadataSource{borrowed, automatic} {
		createSource(database.MetadataSource{
			RepoID: repoA.ID, SourceKey: dict.Name, Kind: KindOfflineSQLite, SchemaType: SchemaGalleryV1, Name: dict.Name, TagDictSourceID: dict.ID,
		})
	}
	manager.mu.Lock()
	manager.activeSync[automatic.ID] = true
	manager.mu.Unlock()
	if err := manager.DeleteRepo(ctx, repoA.ID); !errors.Is(err, ErrBusy) {
		t.Fatalf("deletion during automatic dictionary sync: %v", err)
	}
	if _, err := store.GetMetadataRepo(ctx, repoA.ID); err != nil {
		t.Fatalf("busy deletion removed repo: %v", err)
	}
	manager.mu.Lock()
	delete(manager.activeSync, automatic.ID)
	manager.mu.Unlock()
	if err := manager.DeleteRepo(ctx, repoA.ID); err != nil {
		t.Fatal(err)
	}
	if got, err := store.GetMetadataSource(ctx, borrowed.ID); err != nil || got.RepoID != repoB.ID || !got.Enabled || !got.Ready {
		t.Fatalf("borrowed dictionary changed: %+v, %v", got, err)
	}
	if _, err := store.GetMetadataSource(ctx, automatic.ID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("orphaned automatic dictionary was not cleaned up: %v", err)
	}
}
