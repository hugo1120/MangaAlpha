package archive

import (
	"encoding/binary"
	"hash/crc32"
	"testing"
)

func TestRARListPagesNewerImageFormats(t *testing.T) {
	// RAR4 signature and main header, followed by three stored file headers.
	fixture := readRARFixture(t, "test_read_format_rar.rar")
	data := append([]byte(nil), fixture[:20]...)
	for _, page := range newerImagePages {
		header := make([]byte, 32+len(page.Name))
		header[2] = 0x74 // File header
		binary.LittleEndian.PutUint16(header[3:], 0x8000)
		binary.LittleEndian.PutUint16(header[5:], uint16(len(header)))
		header[24] = 20   // RAR unpack version
		header[25] = 0x30 // Store
		binary.LittleEndian.PutUint16(header[26:], uint16(len(page.Name)))
		copy(header[32:], page.Name)
		binary.LittleEndian.PutUint16(header, uint16(crc32.ChecksumIEEE(header[2:])))
		data = append(data, header...)
	}
	data = append(data, fixture[len(fixture)-7:]...)

	service, book, _ := newRemoteRARTest(t, data)
	pages, err := service.ListPages(t.Context(), book)
	if err != nil {
		t.Fatal(err)
	}
	assertNewerImagePages(t, pages)
}
