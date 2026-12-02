package httpserver

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/xJogger/fake-komga-115/internal/database"
)

func TestAndroidReaderClientSettings(t *testing.T) {
	srv, store, _, _ := setupV27TestServer(t, "")
	const password = "TestReader123!"
	if _, err := store.ClaimAdmin(t.Context(), "owner", password); err != nil {
		t.Fatal(err)
	}
	for _, username := range []string{"alice", "bob"} {
		if _, err := store.CreateUser(t.Context(), database.CreateUserInput{Username: username, Password: password}); err != nil {
			t.Fatal(err)
		}
	}
	handler := srv.Handler()
	const endpoint = "/api/v1/client-settings/user"
	do := func(method, path, user, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		if user != "" {
			req.SetBasicAuth(user, password)
		}
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		return w
	}
	patch := func(user, body string, status int) {
		t.Helper()
		if w := do(http.MethodPatch, endpoint, user, body); w.Code != status {
			t.Errorf("PATCH as %s: status %d, want %d: %s", user, w.Code, status, w.Body)
		}
	}
	type setting struct {
		Value  string `json:"value"`
		Public bool   `json:"allowUnauthenticated"`
	}
	read := func(user string) map[string]setting {
		t.Helper()
		w := do(http.MethodGet, endpoint+"/list", user, "")
		if w.Code != http.StatusOK {
			t.Fatalf("GET as %s: status %d: %s", user, w.Code, w.Body)
		}
		var settings map[string]setting
		if err := json.Unmarshal(w.Body.Bytes(), &settings); err != nil {
			t.Fatal(err)
		}
		return settings
	}
	assertSetting := func(settings map[string]setting, key, want string) {
		t.Helper()
		if got := settings[key]; got.Value != want || got.Public {
			t.Errorf("%s = %+v, want private value %s", key, got, want)
		}
	}

	const global = "android.reader.global"
	const series = "android.reader.series.s_One-2"
	const einkGlobal = "android.reader.eink.global"
	const einkSeries = "android.reader.eink.series.s_One-2"
	const web = "webui.reader.series.s_One-2"
	patch("alice", `{
		"android.reader.global":{"value":"{\"layout\":{\"crop\":true},\"useWebReader\":true}","allowUnauthenticated":true},
		"android.reader.series.s_One-2":{"value":{"direction":"rtl","zoom":2}},
		"android.reader.eink.global":{"value":{"layout":{"crop":false},"useWebReader":false},"allowUnauthenticated":true},
		"android.reader.eink.series.s_One-2":{"value":{"direction":"ltr","zoom":3}},
		"webui.reader.series.s_One-2":{"changes":{"direction":"ltr"}},
		"webui.reader.global":{"value":"original"}
	}`, http.StatusNoContent)
	initial := read("alice")
	assertSetting(initial, einkGlobal, `{"layout":{"crop":false},"useWebReader":false}`)
	assertSetting(initial, einkSeries, `{"direction":"ltr","zoom":3}`)
	if got := read("bob"); len(got) != 0 {
		t.Fatalf("Bob saw Alice's settings: %+v", got)
	}
	patch("bob", `{
		"android.reader.global":{"changes":{"useWebReader":true}},
		"android.reader.eink.global":{"changes":{"scale":2}},
		"android.reader.eink.series.s_One-2":{"changes":{"zoom":4}}
	}`, http.StatusNoContent)

	var writes sync.WaitGroup
	for _, body := range []string{
		`{"android.reader.global":{"changes":{"useWebReader":false},"allowUnauthenticated":true}}`,
		`{"android.reader.global":{"changes":{"scale":1.5}}}`,
		`{"android.reader.series.s_One-2":{"changes":{"zoom":null}}}`,
		`{"android.reader.eink.global":{"changes":{"layout":null,"useWebReader":true},"allowUnauthenticated":true}}`,
		`{"android.reader.eink.global":{"changes":{"scale":2.5}}}`,
		`{"android.reader.eink.series.s_One-2":{"changes":{"direction":null,"keys":[true,2]}}}`,
	} {
		writes.Go(func() { patch("alice", body, http.StatusNoContent) })
	}
	writes.Wait()

	for _, key := range []string{
		"android.reader.series.", "android.reader.series. ", "android.reader.series.a/b", "android.reader.other",
		"android.reader.eink", "android.reader.eink.", "android.reader.eink.other", "android.reader.eink.global.extra",
		" android.reader.eink.global", "android.reader.eink.global\t", "android.reader.eink.series.",
		"android.reader.eink.series.a b", "android.reader.eink.series.a/b", "android.reader.eink.series.a.b",
		"android.reader.eink.series.a\n", "android.reader.eink.series.a\x00b",
	} {
		rawKey, err := json.Marshal(key)
		if err != nil {
			t.Fatal(err)
		}
		w := do(http.MethodPatch, endpoint, "alice", `{`+string(rawKey)+`:{"changes":{"useWebReader":false}}}`)
		if w.Code != http.StatusBadRequest {
			t.Errorf("PATCH invalid key %q: status %d, want 400: %s", key, w.Code, w.Body)
		}
	}
	patch("alice", `{"android.reader.global":{"changes":{"large":"`+strings.Repeat("x", 8192)+`"}}}`, http.StatusBadRequest)
	patch("alice", `{"android.reader.series.s_One-2":{"value":{"large":"`+strings.Repeat("x", 8192)+`"}}}`, http.StatusBadRequest)
	patch("", `{"android.reader.global":{"changes":{"useWebReader":true}}}`, http.StatusUnauthorized)
	if w := do(http.MethodGet, endpoint+"/list", "", ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous settings list = %d, want 401", w.Code)
	}

	alice := read("alice")
	assertSetting(alice, global, `{"layout":{"crop":true},"scale":1.5,"useWebReader":false}`)
	assertSetting(alice, series, `{"direction":"rtl"}`)
	assertSetting(alice, einkGlobal, `{"scale":2.5,"useWebReader":true}`)
	assertSetting(alice, einkSeries, `{"keys":[true,2],"zoom":3}`)
	assertSetting(alice, web, `{"direction":"ltr"}`)
	assertSetting(alice, "webui.reader.global", "original")

	patch("alice", `{
		"android.reader.eink.global":{"value":null},
		"android.reader.eink.series.s_One-2":{"value":null}
	}`, http.StatusNoContent)
	alice = read("alice")
	for _, key := range []string{einkGlobal, einkSeries} {
		if _, exists := alice[key]; exists {
			t.Errorf("Alice's setting %s still exists after deletion", key)
		}
	}
	assertSetting(alice, global, `{"layout":{"crop":true},"scale":1.5,"useWebReader":false}`)
	assertSetting(alice, series, `{"direction":"rtl"}`)

	bob := read("bob")
	assertSetting(bob, global, `{"useWebReader":true}`)
	assertSetting(bob, einkGlobal, `{"scale":2}`)
	assertSetting(bob, einkSeries, `{"zoom":4}`)
}
