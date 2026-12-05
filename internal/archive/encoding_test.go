package archive

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"hash/crc32"
	"strings"
	"sync/atomic"
	"testing"
	"unicode/utf8"

	"github.com/xJogger/fake-komga-115/internal/database"
	"golang.org/x/text/encoding"
	"golang.org/x/text/encoding/japanese"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/traditionalchinese"
)

func TestZIPNonUTF8SubsequentPagesAndLegacyCorruptedIndex(t *testing.T) {
	for _, tc := range []struct {
		name  string
		codec encoding.Encoding
		names []string
	}{
		{"GBK", simplifiedchinese.GBK, []string{"第1页.jpg", "第2页.jpg", "第10页.jpg"}},
		{"Big5", traditionalchinese.Big5, []string{"功/第1頁.jpg", "功/第2頁.jpg", "許/第1頁.jpg"}},
		{"Shift-JIS", japanese.ShiftJIS, []string{"ページ1.jpg", "ページ2.jpg", "ページ10.jpg"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			entries := makeArchiveEncodingEntries(t, tc.codec, tc.names)
			rawNames := make([]string, len(entries))
			for i, entry := range entries {
				rawNames[i] = entry.name
				if utf8.ValidString(entry.name) {
					t.Fatalf("fixture name %q is already UTF-8", entry.name)
				}
			}
			if tc.name == "Big5" && (!strings.HasPrefix(rawNames[0], "\xa5\\/") ||
				!strings.HasPrefix(rawNames[2], "\xb3\\/")) {
				t.Fatalf("Big5 fixture lacks 0x5c trail bytes: %q", rawNames)
			}
			raw := makeArchiveEncodingZIP(t, entries[2], entries[0], entries[1])
			service, book := zipIndexTestService(t, len(raw))
			ctx := context.WithValue(t.Context(), skipPageCacheKey{}, true)
			var opens int
			service.zip.open = func(context.Context, database.Book) (ReaderAtCloser, int64, error) {
				opens++
				return countingZIPReader{bytes.NewReader(raw), &atomic.Int64{}}, int64(len(raw)), nil
			}
			pages, err := service.zip.ListPages(ctx, book)
			if err != nil || len(pages) != len(entries) {
				t.Fatalf("ListPages = %v, %v", pages, err)
			}
			for i, entry := range entries {
				if pages[i].Name != tc.names[i] || pages[i].DataOffset != 0 {
					t.Fatalf("index entry %d = %+v, want deferred offset and name %q", i+1, pages[i], tc.names[i])
				}
				page, err := service.zip.ReadPage(ctx, book, i+1)
				if err != nil || page.Entry.Name != tc.names[i] || string(page.Data) != entry.data {
					t.Fatalf("read page %d from new index = %q, %q, %v", i+1, page.Entry.Name, page.Data, err)
				}
				// Recreate the old index by marshaling the original invalid bytes.
				pages[i].Name = rawNames[i]
			}
			legacyJSON := saveArchiveEncodingIndex(t, service.store, book, pages)
			if tc.name == "GBK" && !strings.Contains(legacyJSON, `\ufffd\ufffd1`) {
				t.Fatalf("legacy index lacks consecutive replacements from encoding/json: %s", legacyJSON)
			}

			// Start with an empty in-memory directory cache and keep page caching disabled.
			reopened := NewZIPService(service.store, nil, service.zip.cache, testLogger())
			reopened.open = service.zip.open
			opens = 0
			for i, entry := range entries {
				page, err := reopened.ReadPage(ctx, book, i+1)
				if err != nil || string(page.Data) != entry.data {
					t.Fatalf("read page %d from legacy index = %q, %v", i+1, page.Data, err)
				}
			}
			if opens != len(entries) {
				t.Fatalf("legacy reads opened the ZIP %d times, want one open per page", opens)
			}
			stored, found, err := service.store.ArchiveIndexRawForVersion(ctx, book.ID, bookVersion(book))
			if err != nil || !found || stored != legacyJSON {
				t.Fatalf("legacy index was not reused: found=%v, err=%v, index=%s", found, err, stored)
			}
		})
	}
}

func TestZIPNonUTF8DirectoryNaturalSort(t *testing.T) {
	names := []string{"上卷/1.jpg", "上卷/2.jpg", "上卷/10.jpg", "下卷/1.jpg", "下卷/2.jpg", "下卷/10.jpg"}
	entries := makeArchiveEncodingEntries(t, simplifiedchinese.GBK, names)
	raw := makeArchiveEncodingZIP(t, entries[5], entries[2], entries[1], entries[4], entries[0], entries[3])
	service, book := zipIndexTestService(t, len(raw))
	service.zip.open = func(context.Context, database.Book) (ReaderAtCloser, int64, error) {
		return countingZIPReader{bytes.NewReader(raw), &atomic.Int64{}}, int64(len(raw)), nil
	}
	pages, err := service.zip.ListPages(t.Context(), book)
	if err != nil || len(pages) != len(names) {
		t.Fatalf("ListPages = %v, %v", pages, err)
	}
	for i, name := range names {
		if pages[i].Name != name {
			t.Errorf("page %d = %q, want %q", i+1, pages[i].Name, name)
		}
	}
}

func TestZIPNonUTF8ChangedEntryRejected(t *testing.T) {
	entries := makeArchiveEncodingEntries(t, simplifiedchinese.GBK, []string{"第1页.jpg"})
	raw := makeArchiveEncodingZIP(t, entries...)
	service, book := zipIndexTestService(t, len(raw))
	var reads atomic.Int64
	reader := countingZIPReader{bytes.NewReader(raw), &reads}
	service.zip.open = func(context.Context, database.Book) (ReaderAtCloser, int64, error) {
		return reader, int64(len(raw)), nil
	}
	pages, err := service.zip.ListPages(t.Context(), book)
	if err != nil || len(pages) != 1 {
		t.Fatalf("ListPages = %v, %v", pages, err)
	}
	for _, field := range []string{"compressed size", "uncompressed size", "CRC"} {
		t.Run(field, func(t *testing.T) {
			entry := pages[0]
			switch field {
			case "compressed size":
				entry.CompressedSize++
			case "uncompressed size":
				entry.UncompressedSize++
			case "CRC":
				entry.CRC32++
			}
			before := reads.Load()
			if _, err := service.zip.readZIPEntry(t.Context(), book, entry, 1<<20, "", reader, int64(len(raw))); !errors.Is(err, ErrInvalidZIP) {
				t.Errorf("readZIPEntry error = %v, want %v", err, ErrInvalidZIP)
			}
			if reads.Load() != before {
				t.Error("read archive bytes after the entry failed validation")
			}
		})
	}
}

func TestZIPNonUTF8ComicInfo(t *testing.T) {
	entries := makeArchiveEncodingEntries(t, traditionalchinese.Big5, []string{"功ComicInfo.xml", "功/ComicInfo.xml", "功/1.jpg"})
	raw := makeArchiveEncodingZIP(t, entries...)
	remote, book, _ := newRemoteRARTest(t, raw)
	book.Name = "book.cbz"
	service := NewZIPService(remote.store, nil, remote.cache, testLogger())
	var hint comicInfoHint
	if _, err := service.ListPages(withComicInfoHint(t.Context(), &hint), book); err != nil {
		t.Fatal(err)
	}
	if hint.name != "功/ComicInfo.xml" {
		t.Fatalf("ComicInfo hint = %q", hint.name)
	}
	for _, candidate := range []comicInfoHint{hint, {}} {
		data, err := service.readComicInfo(t.Context(), book, candidate)
		if err != nil || string(data) != entries[1].data {
			t.Fatalf("ZIP ComicInfo = %q, %v", data, err)
		}
	}
}

func TestRARNonUTF8LegacyIndexAndComicInfo(t *testing.T) {
	names := []string{"上卷/第1页.jpg", "上卷/第2页.jpg", "上卷/第10页.jpg", "上卷/ComicInfo.xml"}
	entries := makeArchiveEncodingEntries(t, simplifiedchinese.GBK, names)
	service, book, _ := newRemoteRARTest(t, makeArchiveEncodingRAR(t, entries))
	ctx := context.WithValue(t.Context(), skipPageCacheKey{}, true)
	var hint comicInfoHint
	pages, err := service.ListPages(withComicInfoHint(ctx, &hint), book)
	if err != nil || len(pages) != 3 {
		t.Fatalf("ListPages = %v, %v", pages, err)
	}
	for i := range pages {
		page, err := service.ReadPage(ctx, book, i+1)
		if err != nil || page.Entry.Name != names[i] || string(page.Data) != entries[i].data {
			t.Fatalf("read RAR page %d = %q, %q, %v", i+1, page.Entry.Name, page.Data, err)
		}
		pages[i].Name = entries[i].name
	}
	saveArchiveEncodingIndex(t, service.store, book, pages)
	for i := range pages {
		page, err := service.ReadPage(ctx, book, i+1)
		if err != nil || string(page.Data) != entries[i].data {
			t.Fatalf("read RAR page %d from legacy index = %q, %v", i+1, page.Data, err)
		}
	}
	if hint.name != names[3] {
		t.Fatalf("ComicInfo hint = %q, want %q", hint.name, names[3])
	}
	legacyHint := comicInfoHint{name: strings.ToValidUTF8(entries[3].name, "\ufffd")}
	for _, candidate := range []comicInfoHint{hint, {name: hint.name}, legacyHint} {
		data, err := service.readComicInfo(ctx, book, candidate)
		if err != nil || string(data) != entries[3].data {
			t.Fatalf("RAR ComicInfo = %q, %v", data, err)
		}
	}
}

func TestArchiveEntryNameCompatibility(t *testing.T) {
	const valid = "日本語/繁體中文/\ufffd1.jpg"
	if got := decodeArchiveEntryName(valid); got != valid {
		t.Fatalf("valid UTF-8 name changed to %q", got)
	}
	if allocs := testing.AllocsPerRun(100, func() {
		if decodeArchiveEntryName(valid) != valid {
			t.Fatal("valid UTF-8 name changed")
		}
	}); allocs != 0 {
		t.Fatalf("valid UTF-8 name allocated %.2f times", allocs)
	}

	raw := "\xb5\xda1.jpg"
	for _, name := range []string{raw, "第1.jpg", "\ufffd\ufffd1.jpg", "\ufffd1.jpg"} {
		if !sameArchiveEntryName(raw, name) {
			t.Errorf("legacy name %q does not match %q", name, raw)
		}
	}
	if sameArchiveEntryName(raw, "\ufffd\ufffd2.jpg") || sameArchiveEntryName("第1.jpg", "\ufffd\ufffd1.jpg") {
		t.Error("accepted a different archive entry name")
	}
	for _, tc := range []struct{ raw, want string }{
		{"\xb3\\.jpg", "許.jpg"},
		{"\x93\xfa\x96\x7b\x8c\xea.jpg", "日本語.jpg"},
		{"\x95\x32\x82\x36.jpg", "𠀀.jpg"},
		{"\xff.jpg", "\ufffd.jpg"},
	} {
		if got := decodeArchiveEntryName(tc.raw); got != tc.want {
			t.Errorf("decodeArchiveEntryName(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}
}

type archiveEncodingEntry struct {
	name, data string
}

func makeArchiveEncodingEntries(t *testing.T, codec encoding.Encoding, names []string) []archiveEncodingEntry {
	t.Helper()
	entries := make([]archiveEncodingEntry, len(names))
	for i, name := range names {
		rawName, err := codec.NewEncoder().String(name)
		if err != nil {
			t.Fatal(err)
		}
		entries[i] = archiveEncodingEntry{rawName, fmt.Sprintf("fixture content %d", i+1)}
	}
	return entries
}

func makeArchiveEncodingZIP(t *testing.T, entries ...archiveEncodingEntry) []byte {
	t.Helper()
	var raw bytes.Buffer
	writer := zip.NewWriter(&raw)
	for _, entry := range entries {
		file, err := writer.CreateHeader(&zip.FileHeader{Name: entry.name, Method: zip.Deflate, NonUTF8: true})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := file.Write([]byte(entry.data)); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	return raw.Bytes()
}

func makeArchiveEncodingRAR(t *testing.T, entries []archiveEncodingEntry) []byte {
	t.Helper()
	fixture := readRARFixture(t, "test_read_format_rar.rar")
	raw := append([]byte(nil), fixture[:20]...)
	for _, entry := range entries {
		name := strings.ReplaceAll(entry.name, "/", "\\")
		header := make([]byte, 32+len(name))
		header[2] = 0x74 // File header
		binary.LittleEndian.PutUint16(header[3:], 0x8000)
		binary.LittleEndian.PutUint16(header[5:], uint16(len(header)))
		binary.LittleEndian.PutUint32(header[7:], uint32(len(entry.data)))
		binary.LittleEndian.PutUint32(header[11:], uint32(len(entry.data)))
		binary.LittleEndian.PutUint32(header[16:], crc32.ChecksumIEEE([]byte(entry.data)))
		header[24] = 20   // RAR unpack version
		header[25] = 0x30 // Store
		binary.LittleEndian.PutUint16(header[26:], uint16(len(name)))
		copy(header[32:], name)
		binary.LittleEndian.PutUint16(header, uint16(crc32.ChecksumIEEE(header[2:])))
		raw = append(raw, header...)
		raw = append(raw, entry.data...)
	}
	return append(raw, fixture[len(fixture)-7:]...)
}

func saveArchiveEncodingIndex(t *testing.T, store *database.Store, book database.Book, pages []PageEntry) string {
	t.Helper()
	index, err := json.Marshal(pages)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.RecordArchiveIndexBuild(t.Context(), book.ID, bookVersion(book), string(index), len(pages), 0); err != nil {
		t.Fatal(err)
	}
	return string(index)
}
