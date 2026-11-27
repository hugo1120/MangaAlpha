package archive

import (
	"bytes"
	"compress/zlib"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"io"
	"os"
	"strings"
	"sync"
	"testing"

	"github.com/xJogger/fake-komga-115/internal/database"
	"github.com/xJogger/fake-komga-115/internal/testutil/pdffixture"
)

func pdfFixtureStream(dict string, data []byte) string {
	return fmt.Sprintf("<< %s /Length %d >>\nstream\n%s\nendstream", dict, len(data), data)
}

type pdfFixture struct {
	bytes.Buffer
	offsets []int
}

func newPDFFixture() *pdfFixture {
	p := &pdfFixture{offsets: []int{0}}
	p.WriteString("%PDF-1.5\n")
	return p
}

func (p *pdfFixture) add(object string) {
	n := len(p.offsets)
	p.offsets = append(p.offsets, p.Len())
	fmt.Fprintf(p, "%d 0 obj\n%s\nendobj\n", n, object)
}

func (p *pdfFixture) classic(trailer string) int {
	at := p.Len()
	fmt.Fprintf(p, "xref\n0 %d\n0000000000 65535 f \n", len(p.offsets))
	for _, offset := range p.offsets[1:] {
		if offset == 0 {
			p.WriteString("0000000000 00000 f \n")
		} else {
			fmt.Fprintf(p, "%010d 00000 n \n", offset)
		}
	}
	fmt.Fprintf(p, "trailer\n<< /Size %d /Root 1 0 R %s >>\nstartxref\n%d\n%%%%EOF\n", len(p.offsets), trailer, at)
	return at
}

func pdfFixtureBase(content, resource, inherited string) *pdfFixture {
	p := newPDFFixture()
	p.add("<< /Type /Catalog /Pages 2 0 R >>")
	p.add(fmt.Sprintf("<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 200 300] %s %s >>", resource, inherited))
	if content == "" {
		p.add("<< /Type /Page /Parent 2 0 R >>")
	} else {
		p.add("<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>")
		p.add(pdfFixtureStream("", []byte(content)))
	}
	return p
}

func pdfFixtureJPEG(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 2, 3))
	for y := range 3 {
		for x := range 2 {
			img.SetRGBA(x, y, color.RGBA{R: uint8(50 + x*180), G: uint8(y * 100), A: 255})
		}
	}
	var data bytes.Buffer
	if err := jpeg.Encode(&data, img, nil); err != nil {
		t.Fatal(err)
	}
	return data.Bytes()
}

func pdfFixtureFlate(t *testing.T, raw []byte) []byte {
	t.Helper()
	var b bytes.Buffer
	z := zlib.NewWriter(&b)
	if _, err := z.Write(raw); err != nil {
		t.Fatal(err)
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func pdfFixtureReader(t *testing.T, raw []byte) *pdfReader {
	t.Helper()
	return &pdfReader{ctx: t.Context(), source: bytes.NewReader(raw), size: int64(len(raw)), remaining: pdfParseBudget}
}

func pdfFixtureFast(t *testing.T, raw []byte, page int) ([]byte, string) {
	t.Helper()
	reader := pdfFixtureReader(t, raw)
	doc, err := openPDF(reader)
	if err != nil {
		t.Fatal(err)
	}
	entries, err := doc.pageIndex()
	if err != nil || page < 1 || page > len(entries) {
		t.Fatalf("page %d, index %+v, err=%v", page, entries, err)
	}
	data, mime, err := fastPDFPage(reader, entries[page-1].PDF)
	if err != nil {
		t.Fatal(err)
	}
	return data, mime
}

func TestPDFJPEGAndIndexPersistence(t *testing.T) {
	jpg := pdfFixtureJPEG(t)
	p := pdfFixtureBase("q 0 0 200 300 re W n 200 0 0 300 0 0 cm /I#6d Do Q",
		"/Resources << /XObject << /Im 5 0 R >> >>", "")
	p.add(pdfFixtureStream("/Subtype /Image /Width 2 /Height 3 /BitsPerComponent 8 /ColorSpace /DeviceRGB /Filter /DCTDecode", jpg))
	p.classic("")
	store, service, book, file := comicInfoFixture(t, "")
	book = replaceComicInfoArchive(t, store, book, file, "scan.PDF", p.Bytes())

	pages, err := service.ListPages(t.Context(), book)
	if err != nil || len(pages) != 1 || pages[0].PDF.Object != 3 || pages[0].PDF.Version != pdfIndexVersion {
		t.Fatalf("pages=%+v err=%v", pages, err)
	}
	got, err := service.ReadPage(t.Context(), book, 1)
	if err != nil || got.Entry.MimeType != "image/jpeg" || !bytes.Equal(got.Data, jpg) {
		t.Fatalf("direct JPEG differs, media=%s err=%v", got.Entry.MimeType, err)
	}
	if service.pdf.renderer.pool != nil {
		t.Fatal("PDFium initialized for a direct JPEG")
	}
	if _, ok, err := store.BookMetadataByID(t.Context(), book.ID); err != nil || ok {
		t.Fatalf("PDF extraction enqueued ComicInfo, found=%v err=%v", ok, err)
	}
	if _, ok, err := store.ArchiveIndexRawForVersion(t.Context(), book.ID, bookVersion(book)); err != nil || !ok {
		t.Fatalf("index persisted=%v err=%v", ok, err)
	}
	if err := os.Remove(file); err != nil {
		t.Fatal(err)
	}
	if _, err := service.ListPages(t.Context(), book); err != nil {
		t.Fatalf("cached index reopened PDF: %v", err)
	}
	if status, changed, err := service.ExtractBookComicInfoWithOptions(t.Context(), book, true); err != nil || changed || status != ComicInfoSkippedUnsupported {
		t.Fatalf("PDF ComicInfo status=%q changed=%v err=%v", status, changed, err)
	}
	stats, err := service.pdf.cache.Stats(t.Context())
	if err != nil || stats[1].Files != 0 {
		t.Fatalf("direct JPEG was cached: %+v, %v", stats, err)
	}
}

func TestPDFFlateColorsAndRotate(t *testing.T) {
	for _, tc := range []struct {
		name, space, params string
		raw                 []byte
		topLeft, topRight   color.Color
	}{
		{"rgb-tiff", "/DeviceRGB", "/Predictor 2 /Columns 2 /Colors 3",
			[]byte{10, 20, 30, 20, 20, 20, 60, 70, 80, 20, 20, 20, 120, 130, 140, 20, 20, 20},
			color.RGBA{120, 130, 140, 255}, color.RGBA{10, 20, 30, 255}},
		{"gray-png", "/DeviceGray", "/Predictor 15 /Columns 2",
			[]byte{1, 10, 5, 2, 50, 50, 0, 120, 140}, color.Gray{120}, color.Gray{10}},
		{"indexed", "[/Indexed /DeviceRGB 2 <ff000000ff000000ff>]", "",
			[]byte{0, 1, 0, 1, 2, 1}, color.RGBA{0, 0, 255, 255}, color.RGBA{255, 0, 0, 255}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := pdfFixtureBase("q 200 0 0 300 0 0 cm /Img Do Q", "/Resources << /XObject << /Img 5 0 R >> >>", "/Rotate 90")
			p.add(pdfFixtureStream(fmt.Sprintf("/Subtype /Image /Width 2 /Height 3 /BitsPerComponent 8 /ColorSpace %s /Filter /FlateDecode /DecodeParms << %s >>", tc.space, tc.params), pdfFixtureFlate(t, tc.raw)))
			p.classic("")
			data, mime := pdfFixtureFast(t, p.Bytes(), 1)
			img, format, err := image.Decode(bytes.NewReader(data))
			if err != nil || format != "png" || mime != "image/png" || img.Bounds().Dx() != 3 || img.Bounds().Dy() != 2 {
				t.Fatalf("rotate/encoding result %v %q %q %v", img, format, mime, err)
			}
			if color.RGBAModel.Convert(img.At(0, 0)) != color.RGBAModel.Convert(tc.topLeft) ||
				color.RGBAModel.Convert(img.At(2, 0)) != color.RGBAModel.Convert(tc.topRight) {
				t.Fatalf("unexpected rotated pixels %v %v", img.At(0, 0), img.At(2, 0))
			}
		})
	}
}

func pdfFixtureBits(bits string) []byte {
	data := make([]byte, (len(bits)+7)/8)
	for i, b := range bits {
		if b == '1' {
			data[i/8] |= 1 << (7 - i%8)
		}
	}
	return data
}

func TestPDFCCITT(t *testing.T) {
	for _, tc := range []struct {
		name string
		k    int
		bits string
		want color.Gray
	}{
		{"group3", 0, "000000000001" + "10011" + "000000000001" + strings.Repeat("000000000001", 5), color.Gray{255}},
		{"group4", -1, "001" + "00110101" + "000101" + "000000000001000000000001", color.Gray{0}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := pdfFixtureBase("200 0 0 300 0 0 cm /Im Do", "/Resources << /XObject << /Im 5 0 R >> >>", "")
			p.add(pdfFixtureStream(fmt.Sprintf("/Subtype /Image /Width 8 /Height 1 /BitsPerComponent 1 /ColorSpace /DeviceGray /Filter /CCITTFaxDecode /DecodeParms << /K %d /Columns 8 /Rows 1 >>", tc.k), pdfFixtureBits(tc.bits)))
			p.classic("")
			data, mime := pdfFixtureFast(t, p.Bytes(), 1)
			img, _, err := image.Decode(bytes.NewReader(data))
			if err != nil || mime != "image/png" || img.Bounds().Dx() != 8 || color.GrayModel.Convert(img.At(0, 0)) != tc.want {
				t.Fatalf("CCITT result %v %q %v", img, mime, err)
			}
		})
	}
}

func TestPDFCrossReferenceStreamsAndRevisions(t *testing.T) {
	for _, hybrid := range []bool{false, true} {
		t.Run(fmt.Sprintf("hybrid=%t", hybrid), func(t *testing.T) {
			p := newPDFFixture()
			objects := []string{"<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 200 300] >>", "<< /Type /Page /Parent 2 0 R >>"}
			var header, content strings.Builder
			for i, object := range objects {
				fmt.Fprintf(&header, "%d %d ", i+1, content.Len())
				fmt.Fprintln(&content, object)
			}
			p.offsets = append(p.offsets, 0, 0, 0)
			p.add(pdfFixtureStream(fmt.Sprintf("/Type /ObjStm /N 3 /First %d /Filter /FlateDecode", header.Len()), pdfFixtureFlate(t, []byte(header.String()+content.String()))))
			xrefAt := p.Len()
			var xref []byte
			for i := range 6 {
				var row [8]byte // PNG predictor byte + 7 byte xref entry.
				switch i {
				case 0:
					binary.BigEndian.PutUint16(row[6:], 65535)
				case 1, 2, 3:
					row[1] = 2
					binary.BigEndian.PutUint32(row[2:], 4)
					binary.BigEndian.PutUint16(row[6:], uint16(i-1))
				case 4, 5:
					row[1] = 1
					at := xrefAt
					if i == 4 {
						at = p.offsets[4]
					}
					binary.BigEndian.PutUint32(row[2:], uint32(at))
				}
				xref = append(xref, row[:]...)
			}
			p.add(pdfFixtureStream("/Type /XRef /Size 6 /Root 1 0 R /W [1 4 2] /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 7 >>", pdfFixtureFlate(t, xref)))
			previous := xrefAt
			if hybrid {
				previous = p.classic(fmt.Sprintf("/XRefStm %d", xrefAt))
			} else {
				fmt.Fprintf(p, "startxref\n%d\n%%%%EOF\n", xrefAt)
			}
			data, _ := pdfFixtureFast(t, p.Bytes(), 1)
			if b, err := jpeg.DecodeConfig(bytes.NewReader(data)); err != nil || b.Width >= b.Height {
				t.Fatalf("initial blank size=%+v err=%v", b, err)
			}
			pageAt := p.Len()
			fmt.Fprint(p, "3 0 obj\n<< /Type /Page /Parent 2 0 R /Rotate -90 >>\nendobj\n")
			next := p.Len()
			fmt.Fprintf(p, "xref\n3 1\n%010d 00000 n \ntrailer\n<< /Size 6 /Prev %d >>\nstartxref\n%d\n%%%%EOF\n", pageAt, previous, next)
			data, _ = pdfFixtureFast(t, p.Bytes(), 1)
			if b, err := jpeg.DecodeConfig(bytes.NewReader(data)); err != nil || b.Width <= b.Height {
				t.Fatalf("incremental blank size=%+v err=%v", b, err)
			}
			cyclic := p.Len()
			fmt.Fprintf(p, "xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 6 /Prev %d >>\nstartxref\n%d\n%%%%EOF\n", cyclic, cyclic)
			if _, err := openPDF(pdfFixtureReader(t, p.Bytes())); !errors.Is(err, ErrInvalidPDF) {
				t.Fatalf("accepted cyclic cross-reference: %v", err)
			}
		})
	}
}

func TestPDFNestedFormsAndBlank(t *testing.T) {
	for _, depth := range []int{6, 12} {
		t.Run(fmt.Sprint(depth), func(t *testing.T) {
			jpg := pdfFixtureJPEG(t)
			p := newPDFFixture()
			p.add("<< /Type /Catalog /Pages 2 0 R >>")
			p.add("<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 200 300] /Resources << /XObject << /F 6 0 R >> >> >>")
			p.add("<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>")
			p.add("<< /Type /Page /Parent 2 0 R >>")
			p.add(pdfFixtureStream("", []byte("q /F Do Q")))
			for i := range depth {
				body := "q /F Do Q"
				if i == depth-1 {
					body = "q 200 0 0 300 0 0 cm /F Do Q"
				}
				p.add(pdfFixtureStream(fmt.Sprintf("/Subtype /Form /BBox [0 0 200 300] /Resources << /XObject << /F %d 0 R >> >>", i+7), []byte(body)))
			}
			p.add(pdfFixtureStream("/Subtype /Image /Width 2 /Height 3 /BitsPerComponent 8 /ColorSpace /DeviceRGB /Filter /DCTDecode", jpg))
			p.classic("")
			if data, _ := pdfFixtureFast(t, p.Bytes(), 1); !bytes.Equal(data, jpg) {
				t.Fatal("nested image was not returned verbatim")
			}
			data, _ := pdfFixtureFast(t, p.Bytes(), 2)
			img, err := jpeg.Decode(bytes.NewReader(data))
			if err != nil || img.Bounds().Dx() != 766 || img.Bounds().Dy() != 1150 || color.GrayModel.Convert(img.At(0, 0)) != (color.Gray{255}) {
				t.Fatalf("blank result=%v err=%v", img, err)
			}
		})
	}
}

type pdfCountingReader struct {
	io.ReaderAt
	bytes  int
	ranges [][2]int64
}

func (r *pdfCountingReader) ReadAt(p []byte, off int64) (int, error) {
	r.bytes += len(p)
	r.ranges = append(r.ranges, [2]int64{off, off + int64(len(p))})
	return r.ReaderAt.ReadAt(p, off)
}

func TestPDFReadsOnlyTargetRanges(t *testing.T) {
	jpg := pdfFixtureJPEG(t)
	p := newPDFFixture()
	p.add("<< /Type /Catalog /Pages 2 0 R >>")
	p.add("<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 200 300] >>")
	p.add("<< /Type /Page /Parent 2 0 R /Contents 5 0 R /Resources << /XObject << /Im 6 0 R >> >> >>")
	p.add("<< /Type /Page /Parent 2 0 R /Contents 7 0 R /Resources << /XObject << /Im 8 0 R >> >> >>")
	p.add(pdfFixtureStream("", []byte("200 0 0 300 0 0 cm /Im Do")))
	imageDict := "/Subtype /Image /Width 2 /Height 3 /BitsPerComponent 8 /ColorSpace /DeviceRGB /Filter /DCTDecode"
	p.add(pdfFixtureStream(imageDict, jpg))
	p.add(pdfFixtureStream("", []byte("200 0 0 300 0 0 cm /Im Do")))
	p.Write(bytes.Repeat([]byte{'\n'}, 1<<20))
	p.add(pdfFixtureStream(imageDict, make([]byte, 8<<20)))
	unrelated := [2]int64{int64(p.offsets[8]), int64(p.Len())}
	p.Write(bytes.Repeat([]byte{'\n'}, 1<<20))
	p.classic("")
	store, service, book, file := comicInfoFixture(t, "")
	book = replaceComicInfoArchive(t, store, book, file, "large.pdf", p.Bytes())
	count := &pdfCountingReader{ReaderAt: bytes.NewReader(p.Bytes())}
	service.pdf.open = func(context.Context, database.Book) (ReaderAtCloser, int64, error) {
		return noopCloseReaderAt{count}, int64(p.Len()), nil
	}
	entries, err := service.ListPages(t.Context(), book)
	if err != nil || len(entries) != 2 || count.bytes > 16<<10 {
		t.Fatalf("index touched %d bytes, pages=%d, err=%v", count.bytes, len(entries), err)
	}
	page, err := service.ReadPage(t.Context(), book, 1)
	if err != nil || !bytes.Equal(page.Data, jpg) || count.bytes > 32<<10 {
		t.Fatalf("page touched %d bytes, err=%v", count.bytes, err)
	}
	for _, r := range count.ranges {
		if r[0] < unrelated[1] && r[1] > unrelated[0] {
			t.Fatalf("read %v touched unrelated image %v", r, unrelated)
		}
	}
}

func TestPDFRenderAndCache(t *testing.T) {
	jpg := pdfFixtureJPEG(t)
	p := pdfFixtureBase("q 200 0 0 300 0 0 cm /Im Do Q BT /F 24 Tf 20 250 Td (PDF fixture) Tj ET 1 0 0 rg 10 10 20 20 re f",
		"/Resources << /XObject << /Im 5 0 R >> /Font << /F 6 0 R >> >>", "/Rotate 90")
	p.add(pdfFixtureStream("/Subtype /Image /Width 2 /Height 3 /BitsPerComponent 8 /ColorSpace /DeviceRGB /Filter /DCTDecode", jpg))
	p.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
	p.classic("")
	store, service, book, file := comicInfoFixture(t, "")
	book = replaceComicInfoArchive(t, store, book, file, "electronic.pdf", p.Bytes())
	if _, err := service.ListPages(t.Context(), book); err != nil || service.pdf.renderer.pool != nil {
		t.Fatalf("index warmed up PDFium, err=%v", err)
	}
	var wg sync.WaitGroup
	results := make([]PageData, 4)
	for i := range results {
		wg.Go(func() {
			page, err := service.ReadPage(t.Context(), book, 1)
			if err != nil {
				t.Errorf("render: %v", err)
			}
			results[i] = page
		})
	}
	wg.Wait()
	decoded, err := jpeg.Decode(bytes.NewReader(results[0].Data))
	if err != nil || decoded.Bounds().Dx() <= decoded.Bounds().Dy() || decoded.Bounds().Dx() > 2200 || bytes.Equal(results[0].Data, jpg) {
		t.Fatalf("rendered page is invalid: %v", err)
	}
	for _, page := range results[1:] {
		if !bytes.Equal(results[0].Data, page.Data) {
			t.Fatal("concurrent reads produced differing JPEGs")
		}
	}
	r, g, b, _ := decoded.At(40, 40).RGBA()
	if r < 50_000 || g > 7_000 || b > 7_000 {
		t.Fatalf("rendered page lost rotated red vector overlay: RGB=(%d,%d,%d)", r, g, b)
	}
	if service.pdf.renderer.pool == nil {
		t.Fatal("complex page did not initialize PDFium")
	}
	stats, err := service.pdf.cache.Stats(t.Context())
	if err != nil || stats[1].Files != 1 || stats[1].Bytes != int64(len(results[0].Data)) {
		t.Fatalf("PDF page not recorded in cache: %+v err=%v", stats, err)
	}
	if err := os.Remove(file); err != nil {
		t.Fatal(err)
	}
	got, err := service.ReadPage(t.Context(), book, 1)
	if err != nil || !bytes.Equal(got.Data, results[0].Data) {
		t.Fatalf("cache hit opened original document or renderer, err=%v", err)
	}
	if err := service.pdf.cache.DeleteBookPages(t.Context(), []string{book.ID}); err != nil {
		t.Fatal(err)
	}
	_, err = service.ReadPage(t.Context(), book, 1)
	if !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("deleted book page cache is still serving the old render: %v", err)
	}
	stats, err = service.pdf.cache.Stats(t.Context())
	if err != nil || stats[1].Files != 0 || stats[1].Bytes != 0 {
		t.Fatalf("deleted render still recorded in cache: %+v err=%v", stats, err)
	}
	service.Close()
	if service.pdf.renderer.pool != nil {
		t.Fatal("archive Close retained PDFium pool")
	}
}

func TestPDFPasswordHandling(t *testing.T) {
	renderer := newPDFRenderer()
	t.Cleanup(renderer.close)
	s := &pdfService{renderer: renderer}
	t.Run("owner-only", func(t *testing.T) {
		raw := pdffixture.Encrypted(t, "")
		pages, err := s.buildIndex(pdfFixtureReader(t, raw))
		if err != nil || len(pages) != 1 || pages[0].PDF.Object != 0 {
			t.Fatalf("owner-only PDF: pages=%v err=%v", pages, err)
		}
		data, err := renderer.render(pdfFixtureReader(t, raw), 1)
		if _, decodeErr := jpeg.DecodeConfig(bytes.NewReader(data)); err != nil || decodeErr != nil {
			t.Fatalf("owner-only render=%v, decode=%v", err, decodeErr)
		}
	})
	t.Run("opening-password", func(t *testing.T) {
		_, err := s.buildIndex(pdfFixtureReader(t, pdffixture.Encrypted(t, "fixture reader")))
		if !errors.Is(err, ErrEncryptedPDF) || isArchivePasswordError(err) {
			t.Fatalf("encrypted PDF returned %v", err)
		}
	})
	t.Run("range-error", func(t *testing.T) {
		ctx := t.Context()
		_, err := s.buildIndex(&pdfReader{ctx: ctx, source: pdfErrorReader{}, size: 10000, remaining: pdfParseBudget})
		if !errors.Is(err, ErrRangeNotSupported) {
			t.Fatalf("remote server without Range returned %v", err)
		}
	})
}

type pdfErrorReader struct{}

func (pdfErrorReader) ReadAt([]byte, int64) (int, error) { return 0, ErrRangeNotSupported }

func TestPDFNeverFallsBackToZIP(t *testing.T) {
	_, service, book, _ := comicInfoFixture(t, "")
	book.Name = "misnamed.pdf"
	if _, err := service.ListPages(t.Context(), book); !errors.Is(err, ErrInvalidPDF) {
		t.Fatalf("PDF extension fell back to ZIP: %v", err)
	}
}

func TestPDFSingleImageGraphicsState(t *testing.T) {
	const fullPage = "200 0 0 300 0 0 cm /Im Do"
	const neutral = "/Type /ExtGState /ca 1 /CA 1 /BM /Normal /SMask /None /AIS false /SA true /LW 2 /LC 1 /LJ 2 /ML 4 /RI /RelativeColorimetric"
	original := pdfFixtureJPEG(t)
	store, service, book, file := comicInfoFixture(t, "")

	for _, tc := range []struct {
		name, state, content, group string
		fast                        bool
	}{
		{name: "neutral state", state: neutral, content: "/GS gs " + fullPage, fast: true},
		{name: "colors", content: "/DeviceGray cs 0.5 sc /DeviceRGB CS 0 0 0 SC /DeviceRGB cs 0 0 0 scn /DeviceGray CS 1 SCN " + fullPage, fast: true},
		{name: "rounded placement", content: "199.8 0 0 300.2 0 0 cm /Im Do", fast: true},
		{name: "fill opacity", state: "/ca 0.5", content: "/GS gs " + fullPage},
		{name: "stroke opacity", state: "/CA 0.5", content: "/GS gs " + fullPage},
		{name: "blend", state: "/BM /Multiply", content: "/GS gs " + fullPage},
		{name: "soft mask", state: "/SMask << /S /Alpha /G 8 0 R >>", content: "/GS gs " + fullPage},
		{name: "clipped", content: "10 10 180 280 re W n " + fullPage},
		{name: "rounded clipping", content: "0.2 0 199.8 300 re W n " + fullPage},
		{name: "letterbox", content: "180 0 0 280 10 10 cm /Im Do"},
		{name: "vector", content: "q " + fullPage + " Q 1 0 0 rg 10 10 20 20 re f"},
		{name: "visible text", content: "q " + fullPage + " Q BT /F 24 Tf 20 250 Td (PDF fixture) Tj ET"},
		{name: "page group", content: fullPage, group: "/Group << /S /Transparency /CS /DeviceRGB >>"},
		{name: "form group", content: "/Form Do"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := newPDFFixture()
			p.add("<< /Type /Catalog /Pages 2 0 R >>")
			p.add("<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 200 300] >>")
			p.add("<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /Im 5 0 R /Form 9 0 R >> /ExtGState << /GS 6 0 R >> /Font << /F 7 0 R >> >> " + tc.group + " >>")
			p.add(pdfFixtureStream("", []byte(tc.content)))
			p.add(pdfFixtureStream("/Subtype /Image /Width 2 /Height 3 /BitsPerComponent 8 /ColorSpace /DeviceRGB /Filter /DCTDecode", original))
			p.add("<< " + tc.state + " >>")
			p.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
			p.add(pdfFixtureStream("/Subtype /Form /BBox [0 0 200 300] /Group << /S /Transparency /CS /DeviceGray >> /Resources << >>",
				[]byte("0.5 g 0 0 100 300 re f")))
			p.add(pdfFixtureStream("/Subtype /Form /BBox [0 0 200 300] /Group << /S /Transparency /CS /DeviceRGB >> /Resources << /XObject << /Im 5 0 R >> >>",
				[]byte(fullPage)))
			p.classic("")
			// Give every synthetic replacement its own archive and render version.
			fixture := replaceComicInfoArchive(t, store, book, file, "scan.pdf", p.Bytes())
			fixture.SHA1 = tc.name
			page, err := service.ReadPage(t.Context(), fixture, 1)
			if err != nil {
				t.Fatal(err)
			}
			if got := bytes.Equal(page.Data, original); got != tc.fast {
				t.Fatalf("direct JPEG=%v, want %v", got, tc.fast)
			}
			if tc.fast && service.pdf.renderer.pool != nil {
				t.Fatal("pure scan initialized PDFium")
			}
			if !tc.fast && service.pdf.renderer.pool == nil {
				t.Fatal("complex page did not use PDFium")
			}
		})
	}
}

func TestPDFGraphicsStateRejectsUnsafeEntries(t *testing.T) {
	for _, key := range []string{"TR", "TR2", "OP", "op", "FL", "Unknown"} {
		if safePDFGraphicsStateValue(key, pdfName("Default")) {
			t.Errorf("accepted ExtGState key %s", key)
		}
	}
}
