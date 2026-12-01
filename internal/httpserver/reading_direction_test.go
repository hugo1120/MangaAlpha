package httpserver

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/xJogger/fake-komga-115/internal/database"
)

func TestKomgaSeriesReadingDirection(t *testing.T) {
	f := newV33HTTPFixture(t, false, false)
	f.library(t, "local", "Local", true)
	f.book(t, "local", "series", "volume", false)
	const path = "/api/v1/series/series"
	check := func(want string) {
		t.Helper()
		response := f.request(t, "owner", http.MethodGet, path, "", http.StatusOK)
		if got := response.Header().Get("X-FK115-Reading-Direction-Explicit"); got != "1" {
			t.Fatalf("reading direction capability header = %q, want 1", got)
		}
		result := decodeV33[struct{ Metadata map[string]any }](t, response)
		if got := result.Metadata["readingDirection"]; got != want {
			t.Fatalf("Komga readingDirection = %#v, want %q", got, want)
		}
	}
	patch := func(direction string) {
		t.Helper()
		f.request(t, "owner", http.MethodPatch, path+"/metadata", fmt.Sprintf(`{"readingDirection":%q}`, direction), http.StatusNoContent)
	}

	check("")
	for _, direction := range []string{"LEFT_TO_RIGHT", "RIGHT_TO_LEFT", "WEBTOON", "VERTICAL", ""} {
		patch(direction)
		check(direction)
	}

	if err := f.store.SetSeriesOneShotOverride(t.Context(), "series", true); err != nil {
		t.Fatal(err)
	}
	patch("RIGHT_TO_LEFT")
	f.request(t, "owner", http.MethodPatch, "/admin/api/series/series/oneshot-metadata",
		`{"readingDirection":"","bookPatch":{"bookId":"volume"}}`, http.StatusNoContent)
	check("")

	patch("LEFT_TO_RIGHT")
	reply := decodeV33[struct{ Succeeded int }](t, f.request(t, "owner", http.MethodPost, "/api/agent/v1/series/batch",
		`{"operations":[{"seriesId":"series","action":"patch_metadata","patch":{"readingDirection":""}}]}`, http.StatusOK))
	if reply.Succeeded != 1 {
		t.Fatalf("Agent patch succeeded = %d", reply.Succeeded)
	}
	check("")
}

func TestKomgaReadingDirectionPatchNullAndOmitted(t *testing.T) {
	f := newV33HTTPFixture(t, false, false)
	f.library(t, "local", "Local", true)
	f.book(t, "local", "series", "volume", false)
	const path = "/api/v1/series/series"
	for _, tc := range []struct{ name, patch, direction, summary string }{
		{"omitted", `{"summary":"Updated"}`, "RIGHT_TO_LEFT", "Updated"},
		{"null", `{"readingDirection":null}`, "", "Original"},
		{"empty", `{"readingDirection":""}`, "", "Original"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f.request(t, "owner", http.MethodPatch, path+"/metadata",
				`{"readingDirection":"RIGHT_TO_LEFT","readingDirectionLock":true,"summary":"Original"}`, http.StatusNoContent)
			f.request(t, "owner", http.MethodPatch, path+"/metadata", tc.patch, http.StatusNoContent)
			result := decodeV33[struct {
				Metadata struct {
					ReadingDirection     string
					ReadingDirectionLock bool
					Summary              string
				}
			}](t, f.request(t, "owner", http.MethodGet, path, "", http.StatusOK))
			if got := result.Metadata; got.ReadingDirection != tc.direction || !got.ReadingDirectionLock || got.Summary != tc.summary {
				t.Fatalf("metadata = %+v, want direction %q, lock true, and summary %q", got, tc.direction, tc.summary)
			}
		})
	}
}

func TestKomgaSeriesFallbackReadingDirection(t *testing.T) {
	dto := seriesDTOWithProgress(database.Series{Name: "Fixture"}, database.SeriesReadProgress{})
	if got := dto["metadata"].(map[string]any)["readingDirection"]; got != "" {
		t.Fatalf("default DTO readingDirection = %#v, want empty string", got)
	}
}
