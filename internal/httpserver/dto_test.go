package httpserver

import (
	"testing"
	"time"

	"github.com/xJogger/fake-komga-115/internal/database"
)

func TestMakePage(t *testing.T) {
	page := makePage([]int{3, 4}, 1, 2, 5, false)
	if page.TotalPages != 3 || page.First || page.Last || page.NumberOfElements != 2 {
		t.Fatalf("unexpected page: %+v", page)
	}
	last := makePage([]int{5}, 2, 2, 5, false)
	if !last.Last || last.Empty {
		t.Fatalf("unexpected last page: %+v", last)
	}
}

func TestBookDTOUsesRemoteFileCreationTime(t *testing.T) {
	scannedAt := time.Date(2026, 6, 11, 8, 0, 0, 0, time.UTC)
	fileCreatedAt := time.Date(2020, 2, 3, 4, 5, 6, 0, time.UTC)
	dto := bookDTO(database.Book{
		CreatedAt: scannedAt, UpdatedAt: scannedAt, FileCreatedAt: &fileCreatedAt,
		Name: "book.cbz",
	}, database.Series{})

	want := fileCreatedAt.Format(time.RFC3339)
	if dto["created"] != want {
		t.Fatalf("created=%v want %s", dto["created"], want)
	}
	metadata := dto["metadata"].(map[string]any)
	if metadata["created"] != want {
		t.Fatalf("metadata.created=%v want %s", metadata["created"], want)
	}
}

func TestBookDTOFallsBackToDatabaseCreationTime(t *testing.T) {
	scannedAt := time.Date(2026, 6, 11, 8, 0, 0, 0, time.UTC)
	dto := bookDTO(database.Book{
		CreatedAt: scannedAt, UpdatedAt: scannedAt, Name: "book.cbz",
	}, database.Series{})

	if dto["created"] != scannedAt.Format(time.RFC3339) {
		t.Fatalf("created=%v", dto["created"])
	}
}

func TestBookDTOTitle(t *testing.T) {
	for _, tc := range []struct {
		name string
		meta database.BookMetadata
		want string
	}{
		{name: "filename", want: "Vol.01.zip"},
		{name: "binding without title", meta: database.BookMetadata{BgmSubjectID: 42}, want: "Vol.01.zip"},
		{name: "manual", meta: database.BookMetadata{Title: "Manual title", TitleLock: true}, want: "Manual title"},
		{name: "ComicInfo", meta: database.BookMetadata{Title: "ComicInfo title", ComicInfoStatus: "parsed"}, want: "ComicInfo title"},
		{name: "Komga", meta: database.BookMetadata{Title: "Komga title", ExtEntryID: "imported"}, want: "Komga title"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			item := database.Book{Name: "Vol.01.zip"}
			dto := bookDTOWithProgressAndMeta(item, database.Series{}, database.SeriesMetadata{}, database.BookReadProgress{}, false, tc.meta)
			if got := dto["metadata"].(map[string]any)["title"]; got != tc.want || dto["name"] != item.Name {
				t.Fatalf("metadata.title = %q, name = %q, want %q and %q", got, dto["name"], tc.want, item.Name)
			}
		})
	}
}
