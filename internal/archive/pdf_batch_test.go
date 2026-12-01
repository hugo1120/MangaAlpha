package archive

import (
	"bytes"
	"context"
	"errors"
	"image"
	"testing"
	"time"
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

func TestPDFBatchWaitReleasesSingleRenderer(t *testing.T) {
	pdf := newPDFFixture()
	pdf.add("<< /Type /Catalog /Pages 2 0 R >>")
	pdf.add("<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] /MediaBox [0 0 100 150] >>")
	pdf.add("<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>")
	pdf.add("<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>")
	pdf.add(pdfFixtureStream("", []byte("1 0 0 rg 0 0 100 150 re f")))
	pdf.classic("")
	store, service, book, file := comicInfoFixture(t, "")
	book = replaceComicInfoArchive(t, store, book, file, "batch.pdf", pdf.Bytes())
	service.pdf.renderer.workers = 1
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	waiting, release := make(chan struct{}), make(chan struct{})
	done := make(chan struct{})
	var batchErr error
	go func() {
		defer close(done)
		pages := 0
		batchErr = service.RenderPDFPages(ctx, book, 150, func(ctx context.Context) error {
			if pages == 0 {
				return nil
			}
			close(waiting)
			select {
			case <-release:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		}, func(ConversionPage) error {
			pages++
			return nil
		})
	}()
	defer func() {
		cancel()
		<-done
	}()
	select {
	case <-waiting:
	case <-ctx.Done():
		t.Fatal("batch did not reach the second page")
	}
	readerCtx, stop := context.WithTimeout(ctx, 3*time.Second)
	defer stop()
	page, err := service.ReadPage(readerCtx, book, 2)
	if err != nil || len(page.Data) == 0 {
		t.Fatalf("interactive render during a batch wait: %v", err)
	}
	close(release)
	<-done
	if batchErr != nil {
		t.Fatal(batchErr)
	}
}
