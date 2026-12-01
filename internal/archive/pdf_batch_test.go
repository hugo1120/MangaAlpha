package archive

import (
	"bytes"
	"context"
	"errors"
	"image"
	"testing"
)

func TestPDFBatchExtractsAndRendersSequentially(t *testing.T) {
	jpg := pdfFixtureJPEG(t)
	p := newPDFFixture()
	p.add("<< /Type /Catalog /Pages 2 0 R >>")
	p.add("<< /Type /Pages /Count 2 /Kids [3 0 R 6 0 R] /MediaBox [0 0 200 300] >>")
	p.add("<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /Im 5 0 R >> >> >>")
	p.add(pdfFixtureStream("", []byte("q 200 0 0 300 0 0 cm /Im Do Q")))
	p.add(pdfFixtureStream("/Subtype /Image /Width 2 /Height 3 /BitsPerComponent 8 /ColorSpace /DeviceRGB /Filter /DCTDecode", jpg))
	p.add("<< /Type /Page /Parent 2 0 R /Contents 7 0 R >>")
	p.add(pdfFixtureStream("", []byte("1 0 0 rg 0 0 200 300 re f")))
	p.classic("")
	store, service, book, file := comicInfoFixture(t, "")
	book = replaceComicInfoArchive(t, store, book, file, "batch.pdf", p.Bytes())
	ctx := t.Context()
	var waits, pages int
	err := service.RenderPDFPages(ctx, book, 300, func(context.Context) error {
		waits++
		return nil
	}, func(page ConversionPage) error {
		pages++
		if waits != pages {
			t.Errorf("page %d delivered after %d waits", pages, waits)
		}
		switch pages {
		case 1:
			if !bytes.Equal(page.Data, jpg) || page.Rendered != nil {
				t.Error("single image did not retain original JPEG bytes")
			}
		case 2:
			if page.Rendered == nil || page.Rendered.Bounds().Size() != image.Pt(200, 300) {
				t.Errorf("complex page rendered at wrong dimensions: %v", page.Rendered)
			} else {
				r, g, b, _ := page.Rendered.At(100, 100).RGBA()
				if r < 60000 || g > 5000 || b > 5000 {
					t.Errorf("missing red vector content: %d %d %d", r, g, b)
				}
			}
		}
		return nil
	})
	if err != nil || pages != 2 {
		t.Fatalf("batch: %d pages, %v", pages, err)
	}
	if stats, err := service.pdf.cache.Stats(ctx); err != nil || stats[1].Files != 0 {
		t.Fatalf("batch wrote reader page cache: %+v, %v", stats, err)
	}
	cancelCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	err = service.RenderPDFPages(cancelCtx, book, 0, func(ctx context.Context) error {
		return ctx.Err()
	}, func(ConversionPage) error {
		cancel()
		return nil
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled batch: %v", err)
	}
}
