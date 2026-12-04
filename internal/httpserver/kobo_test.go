package httpserver

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"io"
	"math"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/xJogger/fake-komga-115/internal/bangumi"
	"github.com/xJogger/fake-komga-115/internal/database"
	"github.com/xJogger/fake-komga-115/internal/kobo"
)

const koboFixturePassword = "fixture-only-password"

type koboHTTPFixture struct {
	t       *testing.T
	server  *Server
	store   *database.Store
	bangumi *bangumi.Service
}

func newKoboHTTPFixture(t *testing.T) koboHTTPFixture {
	t.Helper()
	server, store, bgm := newV27TestServer(t, "")
	service, err := kobo.NewService(t.Context(), server.runtime.DataDir, store, server.archive)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(service.Close)
	server.WithKobo(service)
	if _, err := store.ClaimAdmin(t.Context(), "fixture-owner", koboFixturePassword); err != nil {
		t.Fatal(err)
	}
	return koboHTTPFixture{t, server, store, bgm}
}

func (f koboHTTPFixture) request(method, path, username string, body io.Reader, headers map[string]string, status int) *httptest.ResponseRecorder {
	f.t.Helper()
	r := httptest.NewRequest(method, path, body)
	r.Host = "kobo.example.test"
	r.RemoteAddr = "127.0.0.1:1234"
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	if username != "" {
		r.SetBasicAuth(username, koboFixturePassword)
	}
	w := httptest.NewRecorder()
	f.server.Handler().ServeHTTP(w, r)
	if status >= 0 && w.Code != status {
		f.t.Fatalf("%s returned %d, want %d: %.400s", method, w.Code, status, w.Body.String())
	}
	return w
}

func (f koboHTTPFixture) jsonRequest(method, path, username string, body any, status int) *httptest.ResponseRecorder {
	f.t.Helper()
	b, err := json.Marshal(body)
	if err != nil {
		f.t.Fatal(err)
	}
	return f.request(method, path, username, bytes.NewReader(b), map[string]string{"Content-Type": "application/json"}, status)
}

func koboTestDecode[T any](t *testing.T, w *httptest.ResponseRecorder) T {
	t.Helper()
	var v T
	if err := json.Unmarshal(w.Body.Bytes(), &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func (f koboHTTPFixture) createDevice(user string, changes map[string]any) (path, id string) {
	f.t.Helper()
	result := koboTestDecode[map[string]any](f.t, f.jsonRequest("POST", "/admin/api/me/kobo/devices", user, changes, 201))
	u, err := url.Parse(result["syncUrl"].(string))
	if err != nil {
		f.t.Fatal(err)
	}
	return u.Path, result["id"].(string)
}

func (f koboHTTPFixture) sql(query string, args ...any) {
	f.t.Helper()
	if _, err := f.store.DB().ExecContext(f.t.Context(), query, args...); err != nil {
		f.t.Fatal(err)
	}
}

func (f koboHTTPFixture) seedComic(onDisk bool) database.Book {
	f.t.Helper()
	root := f.t.TempDir()
	if err := f.store.UpsertLibrary(f.t.Context(), database.Library{
		ID: "klib", Name: "Fixture comics", ProviderType: database.ProviderLocal, RootPath: root, Enabled: true,
	}); err != nil {
		f.t.Fatal(err)
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	f.sql(`INSERT INTO series(id,library_id,cid,name,relative_path,books_count,created_at,updated_at,seen_scan_id)
VALUES('kseries','klib','ks','Fixture comics','',1,?,?,'scan')`, now, now)
	var size int
	if onDisk {
		raw := koboFixtureZip(f.t, map[string][]byte{"1.png": koboFixturePNG(f.t)})
		if err := os.WriteFile(filepath.Join(root, "comic.cbz"), raw, 0o600); err != nil {
			f.t.Fatal(err)
		}
		size = len(raw)
	}
	f.sql(`INSERT INTO books(id,series_id,library_id,file_id,parent_cid,name,size,pick_code,number_sort,created_at,updated_at,seen_scan_id)
VALUES('kbook','kseries','klib','comic.cbz','','Comic.cbz',?,'',1,?,?,'scan')`, size, now, now)
	if !onDisk {
		f.sql(`INSERT INTO zip_indexes(book_id,version,page_count,index_json,created_at,updated_at)
VALUES('kbook','fixture',10,'[]',?,?)`, now, now)
	}
	b, err := f.store.BookByID(f.t.Context(), "kbook")
	if err != nil {
		f.t.Fatal(err)
	}
	return b
}

func koboFixtureZip(t *testing.T, entries map[string][]byte) []byte {
	t.Helper()
	var raw bytes.Buffer
	zw := zip.NewWriter(&raw)
	for name, content := range entries {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write(content); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return raw.Bytes()
}

func koboFixturePNG(t *testing.T) []byte {
	t.Helper()
	var b bytes.Buffer
	if err := png.Encode(&b, image.NewGray(image.Rect(0, 0, 30, 45))); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func koboFixtureEPUB(t *testing.T) []byte {
	t.Helper()
	return koboFixtureZip(t, map[string][]byte{
		"mimetype":               []byte("application/epub+zip"),
		"META-INF/container.xml": []byte(`<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>`),
		"book.opf":               []byte(`<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>Fixture Novel</dc:title><dc:creator>Fixture Author</dc:creator><dc:language>en</dc:language></metadata><manifest><item id="text" href="chapter.xhtml" media-type="application/xhtml+xml"/><item id="cover" href="cover.png" media-type="image/png" properties="cover-image"/></manifest><spine><itemref idref="text"/></spine></package>`),
		"chapter.xhtml":          []byte(`<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Fixture</title></head><body><p>Fixture chapter.</p></body></html>`),
		"cover.png":              koboFixturePNG(t),
	})
}

func (f koboHTTPFixture) upload(user string, content io.Reader, target string, status int) *httptest.ResponseRecorder {
	f.t.Helper()
	var preamble bytes.Buffer
	mw := multipart.NewWriter(&preamble)
	if err := mw.WriteField("targetDeviceId", target); err != nil {
		f.t.Fatal(err)
	}
	if _, err := mw.CreateFormFile("file", "fixture.epub"); err != nil {
		f.t.Fatal(err)
	}
	prefix := bytes.Clone(preamble.Bytes())
	preamble.Reset()
	if err := mw.Close(); err != nil {
		f.t.Fatal(err)
	}
	return f.request("POST", "/admin/api/kobo-send/upload", user,
		io.MultiReader(bytes.NewReader(prefix), content, &preamble), map[string]string{"Content-Type": mw.FormDataContentType()}, status)
}

func waitForKobo(t *testing.T, check func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !check() {
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for Kobo side effect")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func (f koboHTTPFixture) sync(path, cursor, kind, id string) string {
	f.t.Helper()
	w := f.request("GET", path+"/v1/library/sync", "", nil, map[string]string{"x-kobo-synctoken": cursor}, 200)
	type syncItem struct {
		BookEntitlement struct {
			ID        string
			IsRemoved bool
		}
		BookMetadata map[string]any
		ReadingState json.RawMessage
	}
	entries := koboTestDecode[[]map[string]syncItem](f.t, w)
	if kind == "" {
		if len(entries) != 0 {
			f.t.Fatalf("wanted no delta, found %d", len(entries))
		}
	} else if len(entries) != 1 {
		f.t.Fatalf("wanted one delta, found %d", len(entries))
	} else {
		item, ok := entries[0][kind]
		if !ok || item.BookEntitlement.ID != id || item.BookEntitlement.IsRemoved != (kind == "ChangedEntitlement") {
			f.t.Fatal("incorrect entitlement delta")
		}
		if kind == "NewEntitlement" && (len(item.ReadingState) == 0 || item.BookMetadata["CoverImageUrl"] == nil) {
			f.t.Fatal("new entitlement missing reading state or cover")
		}
	}
	if next := w.Header().Get("x-kobo-synctoken"); next != "" {
		return next
	}
	f.t.Fatal("missing sync cursor")
	return ""
}

func TestKoboHTTPDeviceInitializationAndSync(t *testing.T) {
	f := newKoboHTTPFixture(t)
	f.seedComic(false)
	owner := "fixture-owner"
	path, deviceID := f.createDevice(owner, map[string]any{"name": "Fixture device"})
	f.request("GET", "/kobo/unknown/v1/initialization", owner, nil, nil, 401)
	w := f.request("GET", path+"/v1/initialization", "", nil, map[string]string{
		"x-kobo-devicemodel": "Kobo Libra Colour", "X-Forwarded-Proto": "https",
	}, 200)
	res := koboTestDecode[map[string]map[string]string](t, w)["Resources"]
	if res["library_sync"] != "https://kobo.example.test"+path+"/v1/library/sync" ||
		!strings.Contains(res["image_url_quality_template"], "{Quality}") || w.Header().Get("Cache-Control") != "private, no-store" {
		t.Fatal("invalid initialization resources")
	}
	waitForKobo(t, func() bool {
		d, err := f.store.KoboDeviceByID(t.Context(), deviceID)
		return err == nil && d.DetectedModel == "Kobo Libra Colour" && d.ModelID == ""
	})
	devices := f.jsonRequest("GET", "/admin/api/me/kobo/devices", owner, nil, 200)
	if strings.Contains(devices.Body.String(), "tokenHash") || strings.Contains(devices.Body.String(), "syncUrl") ||
		!strings.Contains(devices.Body.String(), "kobo_libra_colour") {
		t.Fatal("device list leaked a credential or omitted the matched preset")
	}
	created := koboTestDecode[map[string]any](t, f.jsonRequest("POST", "/api/v1/collections", owner,
		map[string]any{"name": "Fixture collection", "seriesIds": []string{"kseries"}}, 200))
	collection := "/api/v1/collections/" + created["id"].(string)
	f.jsonRequest("PATCH", collection, owner, map[string]any{"koboSync": true}, 204)
	item := koboTestDecode[map[string]any](t, f.jsonRequest("GET", collection, owner, nil, 200))
	if item["koboSync"] != true {
		t.Fatal("collection opt-in was not saved")
	}
	cursor := f.sync(path, "", "NewEntitlement", "comic:kbook")
	cursor = f.sync(path, cursor, "", "")
	f.jsonRequest("PATCH", "/api/v1/books/kbook/read-progress", owner, map[string]any{"page": 4}, 204)
	stateDelta := f.request("GET", path+"/v1/library/sync", "", nil, map[string]string{"x-kobo-synctoken": cursor}, 200)
	states := koboTestDecode[[]struct {
		ChangedReadingState struct{ ReadingState koboReadingState }
	}](t, stateDelta)
	if len(states) != 1 || koboLocationPage(states[0].ChangedReadingState.ReadingState.CurrentBookmark.Location) != 4 {
		t.Fatal("web progress was not sent to the device on its next sync")
	}
	cursor = stateDelta.Header().Get("x-kobo-synctoken")
	f.jsonRequest("PATCH", collection, owner, map[string]any{"koboSync": false}, 204)
	cursor = f.sync(path, cursor, "ChangedEntitlement", "comic:kbook")
	readList := koboTestDecode[map[string]any](t, f.jsonRequest("POST", "/api/v1/readlists", owner,
		map[string]any{"name": "Fixture readlist", "bookIds": []string{"kbook"}}, 200))
	readListPath := "/api/v1/readlists/" + readList["id"].(string)
	f.jsonRequest("PATCH", readListPath, owner, map[string]any{"koboSync": true}, 204)
	r := koboTestDecode[map[string]any](t, f.jsonRequest("GET", readListPath, owner, nil, 200))
	if r["koboSync"] != true {
		t.Fatal("readlist opt-in was not saved")
	}
	cursor = f.sync(path, cursor, "NewEntitlement", "comic:kbook")
	devicePath := "/admin/api/me/kobo/devices/" + deviceID
	f.jsonRequest("PATCH", devicePath, owner, map[string]any{"unreadOnly": true, "adoptDetectedModel": true}, 200)
	f.jsonRequest("PATCH", "/api/v1/books/kbook/read-progress", owner, map[string]any{"completed": true}, 204)
	f.sync(path, cursor, "ChangedEntitlement", "comic:kbook")
	rotated := koboTestDecode[map[string]any](t, f.jsonRequest("POST", devicePath+"/rotate-token", owner, nil, 200))
	f.request("GET", path+"/v1/initialization", "", nil, nil, 401)
	replacement, err := url.Parse(rotated["syncUrl"].(string))
	if err != nil {
		t.Fatal(err)
	}
	f.request("GET", replacement.Path+"/v1/initialization", "", nil, nil, 200)
	f.jsonRequest("DELETE", devicePath, owner, nil, 204)
	f.request("GET", replacement.Path+"/v1/initialization", "", nil, nil, 401)
}

func TestKoboHTTPComicStateLWWAndTracker(t *testing.T) {
	f := newKoboHTTPFixture(t)
	book := f.seedComic(false)
	owner := "fixture-owner"
	now := time.Now().UTC()
	f.sql(`INSERT INTO series_metadata(series_id,bgm_subject_id,scrape_status,status,title,total_book_count,is_nsfw,updated_at)
VALUES('kseries',54321,'matched','ENDED','Fixture',1,0,?)`, now.Format(time.RFC3339Nano))
	var notified atomic.Int32
	f.bangumi.SetAPITransportForTest(bangumiTestTransport(func(r *http.Request) (*http.Response, error) {
		w := httptest.NewRecorder()
		switch {
		case r.URL.Path == "/v0/me":
			_, _ = io.WriteString(w, `{"id":42,"username":"fixture","nickname":"Fixture"}`)
		case r.Method == "GET":
			w.WriteHeader(404)
		default:
			notified.Add(1)
			w.WriteHeader(204)
		}
		return w.Result(), nil
	}))
	f.bangumi.SetTrackerDebounceForTest(10 * time.Millisecond)
	f.jsonRequest("PUT", "/admin/api/bangumi/tracker/config", owner,
		map[string]any{"enabled": true, "accessToken": "fixture-pat", "nsfwMode": "skip"}, 200)
	path, _ := f.createDevice(owner, map[string]any{"name": "Fixture device"})
	statePath := path + "/v1/library/comic:kbook/state"
	write := func(at time.Time, status string, percent int) {
		f.jsonRequest("PUT", statePath, "", map[string]any{"ReadingStates": []any{map[string]any{
			"LastModified": at, "StatusInfo": map[string]string{"Status": status},
			"CurrentBookmark": map[string]int{"ProgressPercent": percent},
		}}}, 200)
	}
	f.jsonRequest("PATCH", "/api/v1/books/kbook/read-progress", owner, map[string]any{"page": 2}, 204)
	web, _, err := f.store.BookReadProgress(t.Context(), book.ID)
	if err != nil {
		t.Fatal(err)
	}
	read := func() koboReadingState {
		return koboTestDecode[[]koboReadingState](t, f.request("GET", statePath, "", nil, nil, 200))[0]
	}
	write(web.UpdatedAt.Add(-time.Nanosecond), "Reading", 80)
	if got := read(); *got.CurrentBookmark.ProgressPercent != 20 || koboLocationPage(got.CurrentBookmark.Location) != 2 {
		t.Fatal("older Kobo state overwrote web state")
	}
	write(web.UpdatedAt.Add(time.Nanosecond), "Reading", 60)
	if got := read(); *got.CurrentBookmark.ProgressPercent != 60 || koboLocationPage(got.CurrentBookmark.Location) != 6 {
		t.Fatal("newer Kobo state did not update web page")
	}
	write(web.UpdatedAt.Add(2*time.Nanosecond), "Finished", 10)
	if got := read(); got.StatusInfo.Status != "Finished" || *got.CurrentBookmark.ProgressPercent != 100 {
		t.Fatal("Kobo completion was not saved")
	}
	waitForKobo(t, func() bool { return notified.Load() > 0 })
	f.jsonRequest("DELETE", "/api/v1/books/kbook/read-progress", owner, nil, 204)
	write(web.UpdatedAt, "Reading", 60)
	if read().StatusInfo.Status != "ReadyToRead" {
		t.Fatal("stale state resurrected reset progress")
	}
}

func TestKoboHTTPSendUploadIsolationProgressAndRemoval(t *testing.T) {
	f := newKoboHTTPFixture(t)
	owner, reader := "fixture-owner", "fixture-reader"
	if _, err := f.store.CreateUser(t.Context(), database.CreateUserInput{Username: reader, Password: koboFixturePassword}); err != nil {
		t.Fatal(err)
	}
	path, device := f.createDevice(reader, map[string]any{"name": "Reader device"})
	otherPath, _ := f.createDevice(reader, map[string]any{"name": "Second reader device"})
	ownerPath, _ := f.createDevice(owner, map[string]any{"name": "Owner device"})
	raw := koboFixtureEPUB(t)
	f.upload(owner, bytes.NewReader(raw), device, 404)
	w := f.upload(reader, bytes.NewReader(raw), device, 201)
	u := koboTestDecode[map[string]any](t, w)
	if u["title"] != "Fixture Novel" || u["authors"] != "Fixture Author" || u["isKepub"] != true || u["hasCover"] != true ||
		u["sizeBytes"].(float64) <= float64(len(raw)) || strings.Contains(w.Body.String(), "filePath") {
		t.Fatal("incorrect upload metadata")
	}
	id := u["id"].(string)
	sendPath := "/admin/api/kobo-send/" + id
	item := "/v1/books/upload:" + id
	f.request("GET", sendPath+"/cover", owner, nil, nil, 404)
	f.jsonRequest("DELETE", sendPath, owner, nil, 404)
	f.request("GET", ownerPath+item+"/download", "", nil, nil, 404)
	f.request("GET", otherPath+item+"/download", "", nil, nil, 404)
	cover := f.request("GET", sendPath+"/cover", reader, nil, nil, 200)
	if cover.Header().Get("Content-Type") != "image/png" || cover.Header().Get("Cache-Control") != "private, no-store" {
		t.Fatal("invalid protected cover headers")
	}
	cursor := f.sync(path, "", "NewEntitlement", "upload:"+id)
	f.sync(otherPath, "", "", "")
	dl := f.request("GET", path+item+"/download", "", nil, nil, 200)
	if dl.Header().Get("Content-Type") != "application/epub+zip" || !strings.Contains(dl.Header().Get("Content-Disposition"), "fixture.kepub.epub") {
		t.Fatal("incorrect EPUB download headers")
	}
	f.request("GET", path+item+"/download", "", nil, map[string]string{"Range": "bytes=0-3"}, 206)
	assertKoboZipEntry(t, dl.Body.Bytes(), "chapter.xhtml", "koboSpan")
	stateURL := path + "/v1/library/upload:" + id + "/state"
	stamp := time.Now().UTC().Truncate(time.Second)
	for _, write := range []struct {
		timeOffset time.Duration
		percent    int
	}{{100 * time.Nanosecond, 45}, {200 * time.Nanosecond, 72}, {150 * time.Nanosecond, 50}} {
		f.jsonRequest("PUT", stateURL, "", map[string]any{
			"LastModified": stamp.Add(write.timeOffset), "StatusInfo": map[string]string{"Status": "Reading"},
			"CurrentBookmark": map[string]any{"ProgressPercent": write.percent, "Location": map[string]string{"Value": "kobo.2.1", "Type": "KoboSpan", "Source": "chapter.xhtml"}},
		}, 200)
	}
	state := koboTestDecode[[]koboReadingState](t, f.request("GET", stateURL, "", nil, nil, 200))[0]
	if *state.CurrentBookmark.ProgressPercent != 72 || !bytes.Contains(state.CurrentBookmark.Location, []byte("kobo.2.1")) {
		t.Fatal("upload state lost LWW ordering or bookmark")
	}
	list := koboTestDecode[map[string]any](t, f.jsonRequest("GET", "/admin/api/kobo-send", reader, nil, 200))
	if list["usedBytes"] != u["sizeBytes"] || list["maxBookBytes"] != float64(200*koboMiB) || list["quotaBytes"] != float64(5*koboGiB) {
		t.Fatal("unexpected upload limits")
	}
	f.jsonRequest("DELETE", sendPath, reader, nil, 204)
	f.request("GET", path+item+"/download", "", nil, nil, 404)
	f.sync(path, cursor, "ChangedEntitlement", "upload:"+id)
	deviceRow, err := f.store.KoboDeviceByTokenHash(t.Context(), koboTokenHash(filepath.Base(path)))
	if err != nil {
		t.Fatal(err)
	}
	ctx := database.WithUserScope(t.Context(), database.UserScope{UserID: deviceRow.UserID})
	row, err := f.store.KoboUploadByID(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{row.FilePath, row.KepubPath, row.CoverPath} {
		if _, err := os.Stat(filepath.Join(f.server.kobo.UploadsDir, filepath.FromSlash(file))); !os.IsNotExist(err) {
			t.Fatal("an upload file remained after deletion")
		}
	}
	f.sql(`INSERT INTO kobo_uploads(id,user_id,filename,title,file_path,size_bytes,created_at,updated_at) VALUES('quota',?,'fixture.epub','Fixture','fixture',?,1,1)`,
		deviceRow.UserID, int64(5*koboGiB)-int64(len(raw))+1)
	f.upload(reader, bytes.NewReader(raw), "", 413)
	w = f.upload(owner, io.LimitReader(koboZeroReader{}, 200*koboMiB+1), "", 413)
	if !strings.Contains(w.Body.String(), "KOBO_BOOK_TOO_LARGE") {
		t.Fatal("the default 200 MiB per-book limit was not enforced")
	}
	f.jsonRequest("PUT", "/admin/api/settings", owner, map[string]int{"kobo_upload_max_book_mib": 1}, 200)
	f.upload(owner, io.LimitReader(koboZeroReader{}, koboMiB+1), "", 413)
}

type koboZeroReader struct{}

func (koboZeroReader) Read(b []byte) (int, error) { clear(b); return len(b), nil }

func assertKoboZipEntry(t *testing.T, raw []byte, name, contains string) {
	t.Helper()
	zr, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		t.Fatal(err)
	}
	f, err := zr.Open(name)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	b, err := io.ReadAll(f)
	if err != nil || !strings.Contains(string(b), contains) {
		t.Fatalf("invalid ZIP entry %s", name)
	}
}

func TestKoboCacheLimitInvalidatesAdminCacheUsage(t *testing.T) {
	f := newKoboHTTPFixture(t)
	const owner = "fixture-owner"
	maxBytes := func() int64 {
		t.Helper()
		rec := f.request(http.MethodGet, "/admin/api/cache", owner, nil, nil, http.StatusOK)
		return koboTestDecode[struct {
			KoboCache struct{ MaxBytes int64 }
		}](t, rec).KoboCache.MaxBytes
	}
	if got := maxBytes(); got != 10*koboGiB {
		t.Fatalf("initial koboCache.maxBytes = %d, want %d", got, 10*koboGiB)
	}
	f.jsonRequest(http.MethodPut, "/admin/api/settings", owner, map[string]int{"kobo_cache_max_gib": 2}, http.StatusOK)
	if got := maxBytes(); got != 2*koboGiB {
		t.Fatalf("updated koboCache.maxBytes = %d, want %d", got, 2*koboGiB)
	}
}

func TestKoboHTTPDownloadPriorityAndAdminCompatibility(t *testing.T) {
	f := newKoboHTTPFixture(t)
	f.seedComic(true)
	owner := "fixture-owner"
	path, _ := f.createDevice(owner, map[string]any{"name": "Fixture device"})
	f.jsonRequest("PUT", "/admin/api/settings", owner, map[string]any{
		"kobo_convert_qps": 6, "kobo_cache_max_gib": 2, "kobo_base_url": "https://reader.example.test/shelf/",
	}, 200)
	w := f.request("GET", path+"/v1/initialization", "", nil, nil, 200)
	resources := koboTestDecode[map[string]map[string]string](t, w)["Resources"]
	if resources["library_sync"] != "https://reader.example.test/shelf"+path+"/v1/library/sync" {
		t.Fatal("configured base URL was not used")
	}
	f.request("POST", path+"/v1/auth/device", "", nil, nil, 404)
	f.jsonRequest("PUT", "/admin/api/settings", owner, map[string]any{"kobo_offline_compat_enabled": true, "kobo_base_url": ""}, 200)
	for _, ep := range []string{"auth/device", "auth/refresh", "analytics/gettests"} {
		f.request("POST", path+"/v1/"+ep, "", nil, nil, 200)
	}
	for _, ep := range []string{"user/profile", "user/loyalty/benefits", "deals", "analytics/gettests"} {
		f.request("GET", path+"/v1/"+ep, "", nil, nil, 200)
	}
	f.request("POST", path+"/v1/analytics/event", "", nil, nil, 204)
	patch := koboTestDecode[map[string]any](t, f.jsonRequest("POST", "/admin/api/me/kobo/kobopatch", owner, map[string]string{
		"firmwareVersion": "4.38.12345", "apiEndpoint": "https://reader.example.test" + path,
	}, 200))
	yaml := patch["yaml"].(string)
	if !strings.Contains(yaml, `\0"`) || strings.ContainsRune(yaml, 0) || !strings.Contains(patch["configuration"].(string), path) {
		t.Fatal("kobopatch termination or configuration missing")
	}
	for _, line := range strings.Split(yaml, "\n") {
		if strings.TrimRight(line, " \t") != line {
			t.Fatal("YAML contains trailing whitespace")
		}
	}
	f.jsonRequest("POST", "/admin/api/me/kobo/kobopatch", owner, map[string]string{
		"firmwareVersion": "4.38.12345\nExtra", "apiEndpoint": "https://reader.example.test",
	}, 400)
	started, release, pending := make(chan struct{}), make(chan struct{}), make(chan struct{})
	q := f.server.kobo.Queue
	block := kobo.Job{Key: kobo.CacheKey{BookID: "active", ProfileHash: "fixture"}, Convert: func(ctx context.Context, w io.Writer, _ func(context.Context) error) error {
		close(started)
		select {
		case <-release:
		case <-ctx.Done():
			return ctx.Err()
		}
		_, err := io.WriteString(w, "active")
		return err
	}}
	if err := q.Enqueue(block); err != nil {
		t.Fatal(err)
	}
	<-started
	if err := q.Enqueue(kobo.Job{Key: kobo.CacheKey{BookID: "pending", ProfileHash: "fixture"}, Convert: func(ctx context.Context, w io.Writer, _ func(context.Context) error) error {
		close(pending)
		<-ctx.Done()
		return ctx.Err()
	}}); err != nil {
		t.Fatal(err)
	}
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		req := httptest.NewRequest("GET", path+"/v1/books/comic:kbook/download", nil)
		w := httptest.NewRecorder()
		f.server.Handler().ServeHTTP(w, req)
		done <- w
	}()
	waitForKobo(t, func() bool {
		jobs := q.Status().QueuedJobs
		return len(jobs) == 2 && jobs[0].BookID == "kbook"
	})
	close(release)
	select {
	case w := <-done:
		if w.Code != 200 || !strings.Contains(w.Header().Get("Content-Disposition"), ".kepub.epub") {
			t.Fatalf("comic download failed with %d: %s", w.Code, w.Body.String())
		}
		assertKoboZipEntry(t, w.Body.Bytes(), "OEBPS/page-1.xhtml", "kobo.1.1")
	case <-time.After(5 * time.Second):
		t.Fatal("explicit download did not jump pending conversion")
	}
	<-pending
	f.request("GET", path+"/v1/books/kbook/download", "", nil, nil, 200)
	status := koboTestDecode[map[string]map[string]any](t, f.jsonRequest("GET", "/admin/api/kobo/queue", owner, nil, 200))["koboQueue"]
	stats := koboTestDecode[map[string]json.RawMessage](t, f.jsonRequest("GET", "/admin/api/cache", owner, nil, 200))
	if status["qps"] != float64(6) || !bytes.Contains(stats["koboCache"], []byte("2147483648")) {
		t.Fatal("Kobo queue or cache settings did not hot update")
	}
	f.jsonRequest("DELETE", "/admin/api/cache/kobo", owner, nil, 204)
	if f.server.kobo.Cache.Stats().FileCount != 0 {
		t.Fatal("Kobo cache was not cleared")
	}
}

func TestKoboHTTPSyncPaginationAndCursorRetry(t *testing.T) {
	f := newKoboHTTPFixture(t)
	path, deviceID := f.createDevice("fixture-owner", map[string]any{"name": "Fixture device"})
	f.sql(`WITH RECURSIVE fixture(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM fixture WHERE n < ?)
INSERT INTO kobo_uploads(id,user_id,filename,title,file_path,size_bytes,created_at,updated_at)
SELECT printf('fixture-%03d',n),?,'fixture.epub','Fixture','fixture',1,1,1 FROM fixture`,
		koboSyncPageSize+2, database.PrimaryAdminUserID)
	first := f.request("GET", path+"/v1/library/sync", "", nil, map[string]string{"x-kobo-synctoken": "e30="}, 200)
	cursor := first.Header().Get("x-kobo-synctoken")
	if cursor == "" || first.Header().Get("x-kobo-sync") != "continue" ||
		len(koboTestDecode[[]json.RawMessage](t, first)) != koboSyncPageSize {
		t.Fatal("invalid first sync page")
	}
	retry := f.request("GET", path+"/v1/library/sync", "", nil, map[string]string{"x-kobo-synctoken": "e30="}, 200)
	if retry.Header().Get("x-kobo-synctoken") != cursor || !bytes.Equal(first.Body.Bytes(), retry.Body.Bytes()) {
		t.Fatal("retry did not return the same first page")
	}
	second := f.request("GET", path+"/v1/library/sync", "", nil, map[string]string{"x-kobo-synctoken": cursor}, 200)
	if second.Header().Get("x-kobo-sync") != "" || len(koboTestDecode[[]json.RawMessage](t, second)) != 2 {
		t.Fatal("second sync page did not contain the remaining entitlements")
	}
	f.sync(path, second.Header().Get("x-kobo-synctoken"), "", "")
	device, err := f.store.KoboDeviceByID(t.Context(), deviceID)
	if err != nil || device.LastSyncAt == 0 || device.SyncPointJSON == "{}" {
		t.Fatal("device checkpoint was not persisted")
	}
	f.request("GET", path+"/v1/library/sync", "", nil, map[string]string{"x-kobo-synctoken": "not_base64"}, 400)
}

func TestKoboHTTPFullSyncWithoutCursorPaginatesAndReplays(t *testing.T) {
	for _, removed := range []int{1, koboSyncPageSize + 1} {
		t.Run(fmt.Sprintf("remove %d", removed), func(t *testing.T) {
			f := newKoboHTTPFixture(t)
			path, deviceID := f.createDevice("fixture-owner", map[string]any{"name": "Fixture device"})
			const total = koboSyncPageSize + 2
			f.sql(`WITH RECURSIVE fixture(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM fixture WHERE n < ?)
INSERT INTO kobo_uploads(id,user_id,filename,title,file_path,size_bytes,created_at,updated_at)
SELECT printf('fixture-%03d',n),?,'fixture.epub','Fixture','fixture',1,1,1 FROM fixture`,
				total, database.PrimaryAdminUserID)

			url := path + "/v1/library/sync"
			get := func(cursor string) *httptest.ResponseRecorder {
				return f.request("GET", url, "", nil, map[string]string{"x-kobo-synctoken": cursor}, 200)
			}
			type syncItem struct {
				BookEntitlement struct {
					ID        string
					IsRemoved bool
				}
			}
			checkPages := func(removed int) string {
				t.Helper()
				first := get("")
				cursor := first.Header().Get("x-kobo-synctoken")
				firstItems := koboTestDecode[[]map[string]syncItem](t, first)
				if cursor == "" || first.Header().Get("x-kobo-sync") != "continue" || len(firstItems) != koboSyncPageSize {
					t.Fatal("invalid cursorless first page")
				}
				if removed <= koboSyncPageSize {
					rows, err := f.store.ListKoboEntitlements(t.Context(), deviceID)
					if err != nil || len(rows) != koboSyncPageSize {
						t.Fatalf("first page committed %d entitlements: %v", len(rows), err)
					}
				}
				retry := get("")
				if retry.Header().Get("x-kobo-synctoken") != cursor || retry.Header().Get("x-kobo-sync") != "continue" ||
					!bytes.Equal(first.Body.Bytes(), retry.Body.Bytes()) {
					t.Fatal("cursorless retry changed the first page")
				}
				second := get(cursor)
				secondItems := koboTestDecode[[]map[string]syncItem](t, second)
				if second.Header().Get("x-kobo-sync") != "" || len(secondItems) != total-koboSyncPageSize {
					t.Fatal("second sync page did not contain the remaining entitlements")
				}
				want := make(map[string]string, total)
				for n := 1; n <= total; n++ {
					kind := "NewEntitlement"
					if n <= removed {
						kind = "ChangedEntitlement"
					}
					want[fmt.Sprintf("upload:fixture-%03d", n)] = kind
				}
				for _, item := range append(firstItems, secondItems...) {
					for kind, change := range item {
						e := change.BookEntitlement
						if want[e.ID] != kind || e.IsRemoved != (kind == "ChangedEntitlement") {
							t.Fatalf("unexpected or duplicate entitlement: %s %+v", kind, e)
						}
						delete(want, e.ID)
					}
				}
				if len(want) != 0 {
					t.Fatalf("missing %d entitlements", len(want))
				}
				return second.Header().Get("x-kobo-synctoken")
			}

			checkPages(0)
			f.sql(`UPDATE kobo_uploads SET deleted_at=2 WHERE user_id=? AND id<=?`,
				database.PrimaryAdminUserID, fmt.Sprintf("fixture-%03d", removed))
			cursor := checkPages(removed)
			f.sync(path, cursor, "", "")
		})
	}
}

func TestKoboUploadDiskQuotaIncludesAllFilesAndSerializesUploads(t *testing.T) {
	f := newKoboHTTPFixture(t)
	const owner = "fixture-owner"
	raw := koboFixtureEPUB(t)
	w := f.upload(owner, bytes.NewReader(raw), "", 201)
	sample := koboTestDecode[struct {
		ID        string
		SizeBytes int64
	}](t, w)
	ctx := t.Context()
	upload, err := f.store.KoboUploadByID(ctx, sample.ID)
	if err != nil {
		t.Fatal(err)
	}
	var actual int64
	for _, path := range []string{upload.FilePath, upload.KepubPath, upload.CoverPath} {
		wantPrefix := database.PrimaryAdminUserID + "/" + upload.ID + "/"
		if !strings.HasPrefix(path, wantPrefix) || strings.Contains(path, "\\") {
			t.Fatalf("invalid stored upload path: %q", path)
		}
		info, err := os.Stat(filepath.Join(f.server.kobo.UploadsDir, filepath.FromSlash(path)))
		if err != nil || info.Size() == 0 {
			t.Fatalf("missing retained upload file: %v", err)
		}
		actual += info.Size()
	}
	if sample.SizeBytes != actual || upload.SizeBytes != actual || actual <= int64(len(raw)) {
		t.Fatalf("recorded size %d / %d, disk usage %d", sample.SizeBytes, upload.SizeBytes, actual)
	}
	f.sql(`UPDATE kobo_uploads SET size_bytes=? WHERE id=?`, len(raw), sample.ID)
	f.server.koboUploadAccounts.Delete(database.PrimaryAdminUserID) // Simulate a server opening legacy upload rows.
	list := koboTestDecode[struct{ UsedBytes int64 }](t, f.request("GET", "/admin/api/kobo-send", owner, nil, nil, 200))
	if list.UsedBytes != actual {
		t.Fatalf("legacy upload accounted for %d bytes, want %d", list.UsedBytes, actual)
	}
	f.jsonRequest("DELETE", "/admin/api/kobo-send/"+sample.ID, owner, nil, 204)
	if used, err := f.store.UserKoboUploadBytes(ctx); err != nil || used != 0 {
		t.Fatalf("deletion left %d reserved bytes: %v", used, err)
	}

	dir := filepath.Join(f.server.kobo.UploadsDir, database.PrimaryAdminUserID)
	// Seed a quota balance so the original and cover fit, but conversion does not.
	balance := 5*koboGiB - actual + 1
	f.sql(`INSERT INTO kobo_uploads(id,user_id,filename,title,file_path,size_bytes,created_at,updated_at)
VALUES('quota-fixture',?,'fixture.epub','Fixture','fixture',?,1,1)`, database.PrimaryAdminUserID, balance)
	rejected := f.upload(owner, bytes.NewReader(raw), "", 413)
	if !strings.Contains(rejected.Body.String(), "KOBO_QUOTA_EXCEEDED") {
		t.Fatal("conversion did not enforce quota")
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
		t.Fatalf("failed conversion left files: %d directories, %v", len(entries), err)
	}

	f.sql(`UPDATE kobo_uploads SET size_bytes=? WHERE id='quota-fixture'`, balance-1)
	entered, release := make(chan struct{}), make(chan struct{})
	results := make(chan int, 2)
	go func() {
		reader := io.MultiReader(koboFixtureReadFunc(func([]byte) (int, error) {
			close(entered)
			<-release
			return 0, io.EOF
		}), bytes.NewReader(raw))
		results <- f.upload(owner, reader, "", -1).Code
	}()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		close(release)
		<-results
		t.Fatal("first upload did not reach the file body")
	}
	secondRead := make(chan struct{})
	go func() {
		reader := io.MultiReader(koboFixtureReadFunc(func([]byte) (int, error) {
			close(secondRead)
			return 0, io.EOF
		}), bytes.NewReader(raw))
		results <- f.upload(owner, reader, "", -1).Code
	}()
	select {
	case <-secondRead:
		t.Error("second upload read its body while the first held the user quota")
	case <-time.After(30 * time.Millisecond):
	}
	close(release)
	one, two := <-results, <-results
	if min(one, two) != 201 || max(one, two) != 413 {
		t.Fatalf("concurrent upload statuses: %d, %d", one, two)
	}
	if used, err := f.store.UserKoboUploadBytes(ctx); err != nil || used != 5*koboGiB {
		t.Fatalf("concurrent accounted usage = %d, err=%v", used, err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 || !entries[0].IsDir() {
		t.Fatalf("unexpected retained upload directories: %v, %v", entries, err)
	}
	files, err := os.ReadDir(filepath.Join(dir, entries[0].Name()))
	if err != nil || len(files) != 3 {
		t.Fatalf("unexpected retained files: %v, %v", files, err)
	}
}

type koboFixtureReadFunc func([]byte) (int, error)

func (f koboFixtureReadFunc) Read(p []byte) (int, error) { return f(p) }

func TestKoboSplitComicProgressRoundTrip(t *testing.T) {
	f := newKoboHTTPFixture(t)
	const owner = "fixture-owner"
	book := f.seedComic(false)
	lib, err := f.store.Library(t.Context(), book.LibraryID)
	if err != nil {
		t.Fatal(err)
	}
	var wide bytes.Buffer
	if err := png.Encode(&wide, image.NewGray(image.Rect(0, 0, 90, 45))); err != nil {
		t.Fatal(err)
	}
	comic := koboFixtureZip(t, map[string][]byte{
		"1.png": wide.Bytes(), "2.png": koboFixturePNG(t), "3.png": wide.Bytes(),
	})
	if err := os.WriteFile(filepath.Join(lib.RootPath, book.FileID), comic, 0o600); err != nil {
		t.Fatal(err)
	}
	f.sql(`UPDATE books SET size=? WHERE id=?`, len(comic), book.ID)
	path, _ := f.createDevice(owner, map[string]any{"name": "Fixture", "spreadMode": "split"})
	downloaded := f.request("GET", path+"/v1/books/comic:"+book.ID+"/download", "", nil, nil, 200)
	assertKoboZipEntry(t, downloaded.Body.Bytes(), "META-INF/mangaalpha-pages.json", "[1,1,2,3,3]")
	if err := f.server.kobo.Cache.Clear(); err != nil {
		t.Fatal(err)
	}
	if f.server.kobo.Cache.Stats().FileCount != 0 {
		t.Fatal("converted KePub survived cache clear")
	}
	statePath := path + "/v1/library/comic:" + book.ID + "/state"
	at := time.Now().UTC()
	for _, step := range []struct {
		generated, source, resume int
		finished                  bool
	}{{2, 1, 1, false}, {3, 2, 3, false}, {4, 3, 4, false}, {5, 3, 5, true}} {
		at = at.Add(time.Second)
		f.jsonRequest("PUT", statePath, "", map[string]any{
			"LastModified": at, "StatusInfo": map[string]string{"Status": "Reading"},
			"CurrentBookmark": map[string]any{
				"ProgressPercent": float64(step.generated*20 - 1),
				"Location":        map[string]string{"Value": fmt.Sprintf("OEBPS/page-%d.xhtml#kobo.1.1", step.generated)},
			},
		}, 200)
		saved, found, err := f.store.BookReadProgress(t.Context(), book.ID)
		if err != nil || !found || saved.Page == nil || *saved.Page != step.source || saved.Completed != step.finished {
			t.Fatalf("generated %d produced wrong source progress: %+v (%v)", step.generated, saved, err)
		}
		read := koboTestDecode[[]koboReadingState](t, f.request("GET", statePath, "", nil, nil, 200))[0]
		if page := koboLocationPage(read.CurrentBookmark.Location); page != step.resume ||
			math.Abs(*read.CurrentBookmark.ProgressPercent-float64(step.resume*20)) > 0.01 ||
			(read.StatusInfo.Status == "Finished") != step.finished {
			t.Fatalf("generated %d returned wrong bookmark: %+v", step.generated, read)
		}
	}

	// Simulate a cached KePub created before page maps were stored in SQLite.
	f.request("GET", path+"/v1/books/comic:"+book.ID+"/download", "", nil, nil, 200)
	f.sql(`DELETE FROM kobo_comic_page_maps WHERE book_id=?`, book.ID)
	withCache := f.request("GET", statePath, "", nil, nil, 200)
	if err := f.server.kobo.Cache.Clear(); err != nil {
		t.Fatal(err)
	}
	afterClear := f.request("GET", statePath, "", nil, nil, 200)
	if !bytes.Equal(withCache.Body.Bytes(), afterClear.Body.Bytes()) {
		t.Fatal("legacy KePub map was not backfilled")
	}
}

func TestKoboReadyToReadClearsContinueReadingAndRejectsOlderProgress(t *testing.T) {
	f := newKoboHTTPFixture(t)
	const owner = "fixture-owner"
	book := f.seedComic(false)
	path, _ := f.createDevice(owner, map[string]any{"name": "Fixture device"})
	statePath := path + "/v1/library/comic:" + book.ID + "/state"
	list := func() bool {
		w := f.request("GET", "/api/v1/books?read_status=IN_PROGRESS", owner, nil, nil, 200)
		return strings.Contains(w.Body.String(), book.ID)
	}
	f.jsonRequest("PATCH", "/api/v1/books/"+book.ID+"/read-progress", owner, map[string]int{"page": 2}, 204)
	if !list() {
		t.Fatal("in-progress book did not appear in continue reading")
	}
	saved, _, err := f.store.BookReadProgress(t.Context(), book.ID)
	if err != nil {
		t.Fatal(err)
	}
	write := func(at time.Time, status string) {
		f.jsonRequest("PUT", statePath, "", map[string]any{
			"LastModified": at, "StatusInfo": map[string]string{"Status": status},
			"CurrentBookmark": map[string]int{"ProgressPercent": 30},
		}, 200)
	}
	stamp := saved.UpdatedAt.Add(time.Second)
	write(stamp, "ReadyToRead")
	write(saved.UpdatedAt.Add(time.Millisecond), "Reading")
	read := koboTestDecode[[]koboReadingState](t, f.request("GET", statePath, "", nil, nil, 200))[0]
	if list() || read.StatusInfo.Status != "ReadyToRead" || !read.LastModified.Equal(stamp) {
		t.Fatalf("reset was lost or still appeared in continue reading: %+v", read)
	}
}

func TestKoboSyncUsesReadyToReadTombstoneTimestamp(t *testing.T) {
	f := newKoboHTTPFixture(t)
	const owner = "fixture-owner"
	book := f.seedComic(false)
	path, _ := f.createDevice(owner, map[string]any{"name": "Fixture device"})
	collection := koboTestDecode[map[string]any](t, f.jsonRequest("POST", "/api/v1/collections", owner,
		map[string]any{"name": "Fixture collection", "seriesIds": []string{book.SeriesID}}, 200))
	f.jsonRequest("PATCH", "/api/v1/collections/"+collection["id"].(string), owner, map[string]bool{"koboSync": true}, 204)
	statePath := path + "/v1/library/comic:" + book.ID + "/state"
	at := time.Now().UTC().Truncate(time.Second)
	write := func(status string, offset time.Duration) {
		f.jsonRequest("PUT", statePath, "", map[string]any{
			"LastModified": at.Add(offset), "StatusInfo": map[string]string{"Status": status},
			"CurrentBookmark": map[string]int{"ProgressPercent": 30},
		}, 200)
	}
	write("Reading", time.Nanosecond)
	cursor := f.sync(path, "", "NewEntitlement", "comic:"+book.ID)
	for _, offset := range []time.Duration{2 * time.Nanosecond, 4 * time.Nanosecond} {
		write("Reading", offset-time.Nanosecond)
		write("ReadyToRead", offset)
		w := f.request("GET", path+"/v1/library/sync", "", nil, map[string]string{"x-kobo-synctoken": cursor}, 200)
		changes := koboTestDecode[[]struct {
			ChangedReadingState struct{ ReadingState koboReadingState }
		}](t, w)
		if len(changes) != 1 {
			t.Fatalf("reset %v produced %d sync changes", offset, len(changes))
		}
		got := changes[0].ChangedReadingState.ReadingState
		single := koboTestDecode[[]koboReadingState](t, f.request("GET", statePath, "", nil, nil, 200))[0]
		if got.StatusInfo.Status != "ReadyToRead" || !got.LastModified.Equal(at.Add(offset)) ||
			!got.LastModified.Equal(single.LastModified) || len(got.CurrentBookmark.Location) != 0 {
			t.Fatalf("sync state for reset %v differs from the tombstone: %+v", offset, got)
		}
		cursor = w.Header().Get("x-kobo-synctoken")
	}
	f.sync(path, cursor, "", "")

	newDevice, _ := f.createDevice(owner, map[string]any{"name": "Second fixture device"})
	w := f.request("GET", newDevice+"/v1/library/sync", "", nil, nil, 200)
	items := koboTestDecode[[]struct {
		NewEntitlement struct{ ReadingState koboReadingState }
	}](t, w)
	if len(items) != 1 || !items[0].NewEntitlement.ReadingState.LastModified.Equal(at.Add(4*time.Nanosecond)) {
		t.Fatal("new entitlement lost the reset timestamp")
	}
}

func TestKoboHTTPCatalogScopeAndPreconversion(t *testing.T) {
	f := newKoboHTTPFixture(t)
	f.seedComic(false)
	reader := "fixture-reader"
	user, err := f.store.CreateUser(t.Context(), database.CreateUserInput{Username: reader, Password: koboFixturePassword})
	if err != nil {
		t.Fatal(err)
	}
	path, _ := f.createDevice(reader, map[string]any{"name": "Fixture device"})
	for _, endpoint := range []string{"/v1/library/kbook/metadata", "/v1/library/comic:kbook/state", "/v1/books/kbook/download", "/v1/books/kbook/thumbnail/300/400/80/false/image.jpg"} {
		f.request("GET", path+endpoint, "", nil, nil, 404)
	}
	list := koboTestDecode[map[string]any](t, f.jsonRequest("POST", "/api/v1/readlists", "fixture-owner",
		map[string]any{"name": "Fixture readlist", "bookIds": []string{"kbook"}}, 200))
	f.createDevice("fixture-owner", map[string]any{"name": "Owner Kobo"})
	preconvert := "/admin/api/me/kobo/preconvert"
	body := map[string]any{"readListId": list["id"]}
	f.jsonRequest("POST", preconvert, reader, body, 404)
	result := koboTestDecode[map[string]int](t, f.jsonRequest("POST", preconvert, "fixture-owner", body, 202))
	if result["queuedCount"] != 1 {
		t.Fatal("preconversion did not enqueue the requested book")
	}
	f.request("GET", "/admin/api/kobo/queue", reader, nil, nil, 403)

	f.sql("UPDATE users SET all_libraries=1 WHERE id=?", user.ID)
	f.request("GET", path+"/v1/library/kbook/metadata", "", nil, nil, 200)
	f.request("GET", path+"/v1/library/comic%3Akbook/metadata", "", nil, nil, 200)
	now := time.Now().UTC().Format(time.RFC3339Nano)
	f.sql(`INSERT INTO series_metadata(series_id,is_nsfw,updated_at) VALUES('kseries',1,?)`, now)
	f.request("GET", path+"/v1/library/kbook/metadata", "", nil, nil, 404)
	f.sql("UPDATE users SET allow_nsfw=1, show_nsfw=1 WHERE id=?", user.ID)
	f.request("GET", path+"/v1/library/kbook/metadata", "", nil, nil, 200)
	f.sql("UPDATE libraries SET enabled=0 WHERE id='klib'")
	f.request("GET", path+"/v1/library/kbook/metadata", "", nil, nil, 404)
	f.sql("UPDATE users SET enabled=0 WHERE id=?", user.ID)
	f.request("GET", path+"/v1/initialization", "", nil, nil, 401)
}

func TestKoboHTTPUploadsAfterDataDirMove(t *testing.T) {
	f := newKoboHTTPFixture(t)
	const owner = "fixture-owner"
	device, deviceID := f.createDevice(owner, map[string]any{"name": "Relocation fixture"})
	ctx := t.Context()
	cursor := ""
	for _, style := range []string{"unix", "windows", "native-copy"} {
		created := koboTestDecode[struct{ ID string }](t, f.upload(owner, bytes.NewReader(koboFixtureEPUB(t)), "", 201))
		u, err := f.store.KoboUploadByID(ctx, created.ID)
		if err != nil {
			t.Fatal(err)
		}
		originals := []string{u.FilePath, u.KepubPath, u.CoverPath}
		legacy := make([]string, len(originals))
		contents := make([][]byte, len(originals))
		oldRoot := filepath.Join(t.TempDir(), "kobo-uploads")
		var total int64
		for i, rel := range originals {
			contents[i], err = os.ReadFile(filepath.Join(f.server.kobo.UploadsDir, filepath.FromSlash(rel)))
			if err != nil {
				t.Fatal(err)
			}
			total += int64(len(contents[i]))
			switch style {
			case "unix":
				legacy[i] = "/old/data/kobo-uploads/" + rel
			case "windows":
				legacy[i] = `C:\old\data\kobo-uploads\` + strings.ReplaceAll(rel, "/", `\`)
			case "native-copy":
				legacy[i] = filepath.Join(oldRoot, filepath.FromSlash(rel))
				if err := os.MkdirAll(filepath.Dir(legacy[i]), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(legacy[i], []byte("old copy"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
		}
		f.sql(`UPDATE kobo_uploads SET file_path=?,kepub_path=?,cover_path=?,size_bytes=? WHERE id=?`,
			legacy[0], legacy[1], legacy[2], len(contents[0]), u.ID)
		f.server.koboUploadAccounts.Delete(u.UserID)
		sendURL := "/admin/api/kobo-send/" + u.ID
		item := "upload:" + u.ID
		list := koboTestDecode[struct {
			UsedBytes int64
			Uploads   []struct {
				ID       string
				HasCover bool
			}
		}](t, f.request("GET", "/admin/api/kobo-send", owner, nil, nil, 200))
		if list.UsedBytes != total || len(list.Uploads) != 1 || list.Uploads[0].ID != u.ID || !list.Uploads[0].HasCover {
			t.Fatalf("%s: moved upload missing or miscounted: %+v", style, list)
		}
		meta := koboTestDecode[[]struct {
			DownloadURLs []struct{ Size int }
		}](t, f.request("GET", device+"/v1/library/"+item+"/metadata", "", nil, nil, 200))
		if meta[0].DownloadURLs[0].Size != len(contents[1]) {
			t.Fatalf("%s: incorrect download size", style)
		}
		for _, target := range []struct {
			path, username string
			content        []byte
		}{
			{device + "/v1/books/" + item + "/download", "", contents[1]},
			{device + "/v1/books/" + item + "/thumbnail", "", contents[2]},
			{sendURL + "/cover", owner, contents[2]},
		} {
			rec := f.request("GET", target.path, target.username, nil, nil, 200)
			if !bytes.Equal(rec.Body.Bytes(), target.content) {
				t.Fatalf("%s: served the wrong file", style)
			}
		}
		cursor = f.sync(device, cursor, "NewEntitlement", item)
		// Simulate an acknowledged revision produced by a pre-move server.
		fields, err := json.Marshal([]string{u.Title, u.Authors, u.Summary, u.Language, legacy[0], legacy[1], legacy[2]})
		if err != nil {
			t.Fatal(err)
		}
		state, err := json.Marshal([]string{u.ReadingStateJSON})
		if err != nil {
			t.Fatal(err)
		}
		revision := fmt.Sprintf("%x:%x", sha256.Sum256(fields), sha256.Sum256(state))
		f.sql(`UPDATE kobo_device_entitlements SET revision=? WHERE device_id=? AND item_id=?`, revision, deviceID, u.ID)
		cursor = f.sync(device, cursor, "", "")
		f.jsonRequest("DELETE", sendURL, owner, nil, 204)
		cursor = f.sync(device, cursor, "ChangedEntitlement", item)
		for i, rel := range originals {
			if _, err := os.Stat(filepath.Join(f.server.kobo.UploadsDir, filepath.FromSlash(rel))); !os.IsNotExist(err) {
				t.Errorf("%s: moved upload survived deletion: %v", style, err)
			}
			if style == "native-copy" {
				raw, err := os.ReadFile(legacy[i])
				if err != nil || string(raw) != "old copy" {
					t.Errorf("old upload was changed: %v", err)
				}
			}
		}
	}
}
