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
		result := decodeV33[struct{ Metadata map[string]any }](t, f.request(t, "owner", http.MethodGet, path, "", http.StatusOK))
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

func TestKomgaSeriesFallbackReadingDirection(t *testing.T) {
	dto := seriesDTOWithProgress(database.Series{Name: "Fixture"}, database.SeriesReadProgress{})
	if got := dto["metadata"].(map[string]any)["readingDirection"]; got != "" {
		t.Fatalf("default DTO readingDirection = %#v, want empty string", got)
	}
}
