package httpserver

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestPageImageSkipsSecondaryPrefetchForExplicitRequests(t *testing.T) {
	for _, route := range []struct {
		name string
		path string
	}{
		{"Komga", "/api/v1/books/%s/pages/2"},
		{"OPDS", opdsKomgaBase + "/books/%s/pages/2"},
	} {
		t.Run(route.name, func(t *testing.T) {
			f := newV33HTTPFixture(t, true, false)
			f.library(t, "lib", "Library", true)
			f.book(t, "lib", "series", "explicit", true)
			f.book(t, "lib", "series", "foreground", true)
			cached := func(book string, page int) bool {
				t.Helper()
				var found bool
				err := f.store.DB().QueryRowContext(t.Context(), `
SELECT EXISTS(SELECT 1 FROM cache_entries
  WHERE cache_type='page' AND cache_key LIKE ?)`, fmt.Sprintf("%s:%%:%d", book, page)).Scan(&found)
				if err != nil {
					t.Fatal(err)
				}
				return found
			}

			for _, flag := range []string{"false", "0"} {
				response := f.request(t, "owner", http.MethodGet,
					fmt.Sprintf(route.path, "explicit")+"?zero_based=false&updateProgress="+flag, "", http.StatusOK)
				if !strings.HasPrefix(response.Header().Get("Content-Type"), "image/") || !cached("explicit", 2) {
					t.Fatal("explicit client request did not load its own image")
				}
			}
			f.request(t, "owner", http.MethodGet, fmt.Sprintf(route.path, "foreground")+"?zero_based=false", "", http.StatusOK)
			deadline := time.Now().Add(3 * time.Second)
			for !cached("foreground", 3) {
				if time.Now().After(deadline) {
					t.Fatal("foreground request did not prefetch page 3")
				}
				time.Sleep(10 * time.Millisecond)
			}
			if cached("explicit", 3) {
				t.Fatal("explicit request caused secondary prefetch of page 3")
			}
		})
	}
}
