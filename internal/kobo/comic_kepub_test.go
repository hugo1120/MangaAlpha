package kobo

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"image/png"
	"io"
	"strings"
	"testing"

	"github.com/xJogger/fake-komga-115/internal/archive"
	"github.com/xJogger/fake-komga-115/internal/database"
)

func TestModelPresetsAndProfile(t *testing.T) {
	dimensions := map[string][2]int{
		"mini": {600, 800}, "touch": {600, 800}, "glo": {758, 1024}, "nia": {758, 1024}, "aura": {758, 1024},
		"aura_hd": {1080, 1440}, "aura_h2o": {1080, 1430}, "aura_one": {1404, 1872},
		"clara_hd": {1072, 1448}, "clara_2e": {1072, 1448}, "clara_bw": {1072, 1448}, "clara_colour": {1072, 1448},
		"libra_h2o": {1264, 1680}, "libra_2": {1264, 1680}, "libra_colour": {1264, 1680},
		"forma": {1440, 1920}, "sage": {1440, 1920}, "elipsa": {1404, 1872}, "elipsa_2e": {1404, 1872},
	}
	if got := len(ModelPresets()); got != len(dimensions)+2 {
		t.Fatalf("preset count=%d", got)
	}
	for name, size := range dimensions {
		id := "kobo_" + name
		model, err := ResolveModel(database.KoboDevice{ModelID: id})
		if err != nil || model.Width != size[0] || model.Height != size[1] || model.IsColor != strings.HasSuffix(name, "_colour") {
			t.Fatalf("%s: %+v, %v", id, model, err)
		}
		if matched, ok := MatchDetectedModel(model.Name); !ok || matched != model {
			t.Fatalf("header %s: %+v %t", model.Name, matched, ok)
		}
	}
	if matched, ok := MatchDetectedModel("  Kobo Libra Color "); !ok || matched.ID != "kobo_libra_colour" {
		t.Fatalf("normalized header: %+v %t", matched, ok)
	}
	if _, ok := MatchDetectedModel("unknown model"); ok {
		t.Fatal("matched unknown model")
	}
	original, err := ResolveModel(database.KoboDevice{DetectedModel: "Kobo Sage"})
	if err != nil || !original.PreserveOriginal || original.Width != 0 {
		t.Fatalf("empty model selected detected settings: %+v, %v", original, err)
	}
	base := database.KoboDevice{ModelID: "custom", CustomWidth: 840, CustomHeight: 1100, IsColor: true, Gamma: 1}
	custom, err := ResolveModel(base)
	if err != nil || custom.Width != 840 || custom.Height != 1100 || !custom.IsColor {
		t.Fatalf("custom: %+v, %v", custom, err)
	}
	profile := ProfileHash(base)
	for name, change := range map[string]func(*database.KoboDevice){
		"model":        func(d *database.KoboDevice) { d.ModelID = "" },
		"width":        func(d *database.KoboDevice) { d.CustomWidth++ },
		"height":       func(d *database.KoboDevice) { d.CustomHeight++ },
		"color":        func(d *database.KoboDevice) { d.IsColor = false },
		"direction":    func(d *database.KoboDevice) { d.ReadingDirection = "LTR" },
		"spread":       func(d *database.KoboDevice) { d.SpreadMode = "rotate" },
		"crop":         func(d *database.KoboDevice) { d.CropMargins = true },
		"gamma":        func(d *database.KoboDevice) { d.Gamma = 1.8 },
		"anti-rainbow": func(d *database.KoboDevice) { d.AntiRainbow = true },
	} {
		device := base
		change(&device)
		if got := ProfileHash(device); got == profile {
			t.Errorf("%s did not change profile hash", name)
		}
	}
	base.DetectedModel, base.UnreadOnly = "Kobo Sage", true
	if got := ProfileHash(base); got != profile {
		t.Fatal("non-conversion settings changed profile hash")
	}
}

func comicTestZip(t *testing.T, src image.Image, device database.KoboDevice) *zip.Reader {
	t.Helper()
	var data, out bytes.Buffer
	if err := png.Encode(&data, src); err != nil {
		t.Fatal(err)
	}
	source := func(ctx context.Context, wait func(context.Context) error, visit func(archive.ConversionPage) error) error {
		if err := wait(ctx); err != nil {
			return err
		}
		return visit(archive.ConversionPage{Data: data.Bytes()})
	}
	waits := 0
	if err := ConvertComicToKepub(t.Context(), &out, ComicMeta{ID: "fixture", Title: "A & B"}, device, source,
		func(context.Context) error { waits++; return nil }); err != nil {
		t.Fatal(err)
	}
	if waits != 1 {
		t.Fatalf("wait called %d times per source page", waits)
	}
	zr, err := zip.NewReader(bytes.NewReader(out.Bytes()), int64(out.Len()))
	if err != nil {
		t.Fatal(err)
	}
	if zr.File[0].Name != "mimetype" || zr.File[0].Method != zip.Store || zr.File[0].Flags&8 != 0 ||
		entryText(t, zr, "mimetype") != epubMimetype {
		t.Fatalf("invalid first EPUB member: %+v", zr.File[0].FileHeader)
	}
	for _, name := range []string{"META-INF/container.xml", "OEBPS/content.opf", "OEBPS/nav.xhtml", "OEBPS/toc.ncx", "OEBPS/page-1.xhtml"} {
		assertXML(t, entryText(t, zr, name))
	}
	return zr
}

func entryText(t *testing.T, z *zip.Reader, name string) string {
	t.Helper()
	file, err := z.Open(name)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	data, err := io.ReadAll(file)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func assertXML(t *testing.T, data string) {
	t.Helper()
	d := xml.NewDecoder(strings.NewReader(data))
	for {
		if _, err := d.Token(); err == io.EOF {
			return
		} else if err != nil {
			t.Fatalf("invalid XML: %v", err)
		}
	}
}

func comicJPEG(t *testing.T, zr *zip.Reader, name string) image.Image {
	t.Helper()
	img, err := jpeg.Decode(strings.NewReader(entryText(t, zr, "OEBPS/images/"+name+".jpg")))
	if err != nil {
		t.Fatal(err)
	}
	return img
}

func TestComicKepubSpreadDirectionAndPreservation(t *testing.T) {
	spread := image.NewRGBA(image.Rect(0, 0, 120, 70))
	draw.Draw(spread, image.Rect(0, 0, 60, 70), image.NewUniform(color.RGBA{R: 255, A: 255}), image.Point{}, draw.Src)
	draw.Draw(spread, image.Rect(60, 0, 120, 70), image.NewUniform(color.RGBA{B: 255, A: 255}), image.Point{}, draw.Src)
	for _, direction := range []string{"RTL", "LTR"} {
		t.Run(direction, func(t *testing.T) {
			zr := comicTestZip(t, spread, database.KoboDevice{ReadingDirection: direction})
			opf := entryText(t, zr, "OEBPS/content.opf")
			for _, snippet := range []string{`page-progression-direction="` + strings.ToLower(direction) + `"`,
				`pre-paginated`, `properties="cover-image"`, "A &amp; B", `idref="page2"`} {
				if !strings.Contains(opf, snippet) {
					t.Errorf("OPF missing %s", snippet)
				}
			}
			page := entryText(t, zr, "OEBPS/page-1.xhtml")
			if !strings.Contains(page, `<meta name="viewport" content="width=60, height=70"/>`) ||
				!strings.Contains(page, `<span class="koboSpan" id="kobo.1.1">`) {
				t.Fatalf("page XHTML missing viewport or Kobo span: %s", page)
			}
			for n, name := range []string{"1", "2"} {
				img := comicJPEG(t, zr, name)
				r, _, b, _ := img.At(30, 35).RGBA()
				wantRed := (direction == "LTR") == (n == 0)
				if img.Bounds() != image.Rect(0, 0, 60, 70) || (wantRed && r < 60000) || (!wantRed && b < 60000) {
					t.Fatalf("page %d: %v red=%d blue=%d", n+1, img.Bounds(), r, b)
				}
			}
		})
	}
	for _, test := range []struct {
		mode   string
		bounds image.Rectangle
	}{{"rotate", image.Rect(0, 0, 70, 120)}, {"keep", spread.Bounds()}} {
		zr := comicTestZip(t, spread, database.KoboDevice{SpreadMode: test.mode})
		if img := comicJPEG(t, zr, "1"); img.Bounds() != test.bounds {
			t.Errorf("%s: got %v want %v", test.mode, img.Bounds(), test.bounds)
		}
	}
}

func TestComicCropGammaAndKaleido(t *testing.T) {
	page := image.NewRGBA(image.Rect(0, 0, 100, 200))
	draw.Draw(page, page.Bounds(), image.White, image.Point{}, draw.Src)
	draw.Draw(page, image.Rect(10, 15, 90, 170), image.NewUniform(color.RGBA{R: 80, G: 130, B: 190, A: 255}), image.Point{}, draw.Src)
	draw.Draw(page, image.Rect(45, 186, 55, 192), image.Black, image.Point{}, draw.Src)
	if got := cropComicMargins(page); got != image.Rect(10, 15, 90, 170) {
		t.Fatalf("crop including page number: %v", got)
	}
	d := database.KoboDevice{ModelID: "kobo_mini", Gamma: 1, CropMargins: true}
	neutral := comicJPEG(t, comicTestZip(t, page, d), "1")
	d.Gamma = 1.8
	dark := comicJPEG(t, comicTestZip(t, page, d), "1")
	gr, gg, gb, _ := neutral.At(200, 400).RGBA()
	dr, _, _, _ := dark.At(200, 400).RGBA()
	if neutral.Bounds().Dy() != 800 || gr != gg || gg != gb || gr <= dr+1000 {
		t.Fatalf("grayscale gamma: bounds=%v gray=(%d,%d,%d) dark=%d", neutral.Bounds(), gr, gg, gb, dr)
	}
	stripes := image.NewRGBA(image.Rect(0, 0, 40, 60))
	for y := range 60 {
		for x := range 40 {
			stripes.SetRGBA(x, y, color.RGBA{R: uint8(255 * (x % 2)), B: 160, A: 255})
		}
	}
	d = database.KoboDevice{ModelID: "custom", CustomWidth: 40, CustomHeight: 60, IsColor: true}
	model, err := ResolveModel(d)
	if err != nil {
		t.Fatal(err)
	}
	full := comicPart{bounds: stripes.Bounds()}
	crisp := processComicImage(stripes, full, model, d)
	d.AntiRainbow = true
	soft := processComicImage(stripes, full, model, d)
	crispR, _, _, _ := crisp.At(1, 20).RGBA()
	softR, softG, softB, _ := soft.At(1, 20).RGBA()
	if softR >= crispR || softG != 0 || softB < 39000 {
		t.Fatalf("anti-rainbow softened color: (%d,%d,%d), initial red=%d", softR, softG, softB, crispR)
	}
	colorPage := comicJPEG(t, comicTestZip(t, stripes, d), "1")
	r, g, b, _ := colorPage.At(3, 20).RGBA()
	if colorPage.Bounds() != stripes.Bounds() || (r == g && g == b) {
		t.Fatalf("colour output lost RGB or size: %v (%d,%d,%d)", colorPage.Bounds(), r, g, b)
	}
	long := image.NewGray(image.Rect(0, 0, 5, 3500))
	if b := processComicImage(long, comicPart{bounds: long.Bounds()}, ModelPreset{PreserveOriginal: true}, d).Bounds(); b.Dy() != 3200 {
		t.Fatalf("original safety clamp: %v", b)
	}
}

func TestComicConversionContextCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	source := func(ctx context.Context, before func(context.Context) error, _ func(archive.ConversionPage) error) error {
		return before(ctx)
	}
	if err := ConvertComicToKepub(ctx, io.Discard, ComicMeta{}, database.KoboDevice{}, source, nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled conversion: %v", err)
	}
}
