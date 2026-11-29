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
	const web = "webui.reader.series.s_One-2"
	patch("alice", `{
		"android.reader.global":{"value":"{\"layout\":{\"crop\":true},\"useWebReader\":true}","allowUnauthenticated":true},
		"android.reader.series.s_One-2":{"value":{"direction":"rtl","zoom":2}},
		"webui.reader.series.s_One-2":{"changes":{"direction":"ltr"}},
		"webui.reader.global":{"value":"original"}
	}`, http.StatusNoContent)
	if got := read("bob"); len(got) != 0 {
		t.Fatalf("Bob saw Alice's settings: %+v", got)
	}
	patch("bob", `{"android.reader.global":{"changes":{"useWebReader":true}}}`, http.StatusNoContent)

	var writes sync.WaitGroup
	for _, body := range []string{
		`{"android.reader.global":{"changes":{"useWebReader":false},"allowUnauthenticated":true}}`,
		`{"android.reader.global":{"changes":{"scale":1.5}}}`,
		`{"android.reader.series.s_One-2":{"changes":{"zoom":null}}}`,
	} {
		writes.Go(func() { patch("alice", body, http.StatusNoContent) })
	}
	writes.Wait()

	for _, key := range []string{"android.reader.series.", "android.reader.series. ", "android.reader.series.a/b", "android.reader.other"} {
		rawKey, err := json.Marshal(key)
		if err != nil {
			t.Fatal(err)
		}
		patch("alice", `{`+string(rawKey)+`:{"changes":{"useWebReader":false}}}`, http.StatusBadRequest)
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
	assertSetting(alice, web, `{"direction":"ltr"}`)
	assertSetting(alice, "webui.reader.global", "original")
	assertSetting(read("bob"), global, `{"useWebReader":true}`)
}
