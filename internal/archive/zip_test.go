package archive

import (
	"archive/zip"
	"bytes"
	"testing"

	"github.com/nwaples/rardecode/v2"
)

func TestMimeType(t *testing.T) {
	tests := map[string]string{
		"a.JPG":  "image/jpeg",
		"a.png":  "image/png",
		"a.webp": "image/webp",
		"a.txt":  "",
		"a.JXL":  "image/jxl",
		"a.HEIF": "image/heif",
		"a.HEIC": "image/heic",
	}
	for name, want := range tests {
		if got := MimeType(name); got != want {
			t.Fatalf("MimeType(%q)=%q want %q", name, got, want)
		}
	}
}

func TestArchiveMediaType(t *testing.T) {
	tests := map[string]string{
		"book.cbz": "application/zip",
		"book.zip": "application/zip",
		"book.cbr": "application/x-rar-compressed",
		"book.PDF": "application/pdf",
		"book.RAR": "application/x-rar-compressed",
		"book.7z":  "application/octet-stream",
	}
	for name, want := range tests {
		if got := MediaType(name); got != want {
			t.Fatalf("MediaType(%q)=%q want %q", name, got, want)
		}
	}
}

func TestRARPageEntries(t *testing.T) {
	files := []*rardecode.File{
		{FileHeader: rardecode.FileHeader{Name: "10.png", PackedSize: 10, UnPackedSize: 20}},
		{FileHeader: rardecode.FileHeader{Name: "notes.txt", PackedSize: 1, UnPackedSize: 1}},
		{FileHeader: rardecode.FileHeader{Name: "2.jpg", PackedSize: 30, UnPackedSize: 40}},
	}
	pages, err := rarPageEntries(files)
	if err != nil {
		t.Fatal(err)
	}
	if len(pages) != 2 ||
		pages[0].Name != "2.jpg" || pages[0].ArchiveIndex != 2 || pages[0].Number != 1 ||
		pages[1].Name != "10.png" || pages[1].ArchiveIndex != 0 || pages[1].Number != 2 {
		t.Fatalf("unexpected RAR pages: %+v", pages)
	}
}

var newerImagePages = []PageEntry{
	{Name: "1.JXL", MimeType: "image/jxl"},
	{Name: "2.heif", MimeType: "image/heif"},
	{Name: "3.heic", MimeType: "image/heic"},
}

func TestZIPListPagesNewerImageFormats(t *testing.T) {
	var data bytes.Buffer
	writer := zip.NewWriter(&data)
	for _, page := range newerImagePages {
		if _, err := writer.Create(page.Name); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	remote, book, _ := newRemoteRARTest(t, data.Bytes())
	book.Name = "book.cbz"
	service := NewZIPService(remote.store, nil, remote.cache, remote.logger)
	pages, err := service.ListPages(t.Context(), book)
	if err != nil {
		t.Fatal(err)
	}
	assertNewerImagePages(t, pages)
}

func assertNewerImagePages(t *testing.T, pages []PageEntry) {
	t.Helper()
	if len(pages) != len(newerImagePages) {
		t.Fatalf("unexpected pages: %+v", pages)
	}
	for i, want := range newerImagePages {
		if got := pages[i]; got.Number != i+1 || got.Name != want.Name || got.MimeType != want.MimeType {
			t.Errorf("page %d = %+v, want %s (%s)", i+1, got, want.Name, want.MimeType)
		}
	}
}
