package kobo

import (
	"image"
	"image/color"
	"math"

	"github.com/xJogger/fake-komga-115/internal/database"
	"golang.org/x/image/draw"
)

const (
	maxImageEdge   = 3200
	maxImagePixels = 24_000_000
)

func comicInk(src image.Image, x, y int) bool {
	r, g, b, a := src.At(x, y).RGBA()
	return min(r, g, b)+0xffff-a < 0xf000
}

func cropComicMargins(src image.Image) image.Rectangle {
	b := src.Bounds()
	var ink, artwork, footer image.Rectangle
	for y := b.Min.Y; y < b.Max.Y; y++ {
		left, right := b.Max.X, b.Min.X
		for x := b.Min.X; x < b.Max.X; x++ {
			if comicInk(src, x, y) {
				left, right = min(left, x), max(right, x+1)
			}
		}
		if right <= left {
			continue
		}
		row := image.Rect(left, y, right, y+1)
		ink = ink.Union(row)
		// A short, narrow band in the bottom 10% can be a page number.
		if y < b.Max.Y-b.Dy()/10 || row.Dx() > b.Dx()/8 {
			artwork, footer = ink, image.Rectangle{}
		} else {
			footer = footer.Union(row)
		}
	}
	if !footer.Empty() && footer.Dx() <= b.Dx()/8 && footer.Dy() <= b.Dy()/22 &&
		!artwork.Empty() && footer.Min.Y-artwork.Max.Y >= max(3, b.Dy()/40) {
		return artwork
	}
	if ink.Empty() {
		return b
	}
	return ink
}

type comicPart struct {
	bounds   image.Rectangle
	rotation int
}

func comicParts(b image.Rectangle, spread, direction string) []comicPart {
	if float64(b.Dx()) <= 1.15*float64(b.Dy()) || b.Dx() < 2 || spread == "keep" {
		return []comicPart{{bounds: b}}
	}
	if spread == "rotate" {
		rotation := 1
		if direction == "rtl" {
			rotation = -1
		}
		return []comicPart{{bounds: b, rotation: rotation}}
	}
	mid := b.Min.X + b.Dx()/2
	left := comicPart{bounds: image.Rect(b.Min.X, b.Min.Y, mid, b.Max.Y)}
	right := comicPart{bounds: image.Rect(mid, b.Min.Y, b.Max.X, b.Max.Y)}
	if direction == "rtl" {
		return []comicPart{right, left}
	}
	return []comicPart{left, right}
}

type comicPartImage struct {
	image.Image
	bounds image.Rectangle
}

func (p comicPartImage) Bounds() image.Rectangle { return p.bounds }

type rotatedComicImage struct {
	image.Image
	part comicPart
}

func (p rotatedComicImage) Bounds() image.Rectangle {
	return image.Rect(0, 0, p.part.bounds.Dy(), p.part.bounds.Dx())
}

func (p rotatedComicImage) At(x, y int) color.Color {
	b := p.part.bounds
	if p.part.rotation > 0 {
		return p.Image.At(b.Min.X+y, b.Max.Y-1-x)
	}
	return p.Image.At(b.Max.X-1-y, b.Min.Y+x)
}

func processComicImage(src image.Image, part comicPart, model ModelPreset, device database.KoboDevice) image.Image {
	var view image.Image = comicPartImage{Image: src, bounds: part.bounds}
	if part.rotation != 0 {
		view = rotatedComicImage{Image: src, part: part}
	}
	b := view.Bounds()
	w, h := b.Dx(), b.Dy()
	scale := min(1, float64(maxImageEdge)/float64(max(w, h)), math.Sqrt(float64(maxImagePixels)/float64(w)/float64(h)))
	if !model.PreserveOriginal {
		scale = min(float64(model.Width)/float64(w), float64(model.Height)/float64(h))
	}
	dstBounds := image.Rect(0, 0, max(1, int(math.Round(float64(w)*scale))), max(1, int(math.Round(float64(h)*scale))))
	if model.PreserveOriginal || model.IsColor {
		img := image.NewRGBA(dstBounds)
		draw.Draw(img, dstBounds, image.White, image.Point{}, draw.Src)
		draw.CatmullRom.Scale(img, dstBounds, view, b, draw.Over, nil)
		if model.IsColor && device.AntiRainbow {
			return softenComicColor(img)
		}
		return img
	}
	img := image.NewGray(dstBounds)
	draw.Draw(img, dstBounds, image.White, image.Point{}, draw.Src)
	draw.CatmullRom.Scale(img, dstBounds, view, b, draw.Over, nil)
	adjustComicGray(img, device.Gamma)
	return img
}

func adjustComicGray(img *image.Gray, gamma float64) {
	if gamma <= 0 || math.IsInf(gamma, 0) || math.IsNaN(gamma) {
		gamma = 1
	}
	var counts [256]int
	for _, pixel := range img.Pix {
		counts[pixel]++
	}
	var low, high int
	budget := len(img.Pix) / 100
	for n := 0; low < 255 && n+counts[low] <= budget; low++ {
		n += counts[low]
	}
	for n := 0; high < 255 && n+counts[255-high] <= budget; high++ {
		n += counts[255-high]
	}
	// Limit stretching so soft tones remain readable and flat art stays flat.
	low, high = min(low, 24), 255-min(high, 24)
	var lut [256]uint8
	for i := range lut {
		v := min(1, max(0, float64(i-low)/float64(high-low)))
		lut[i] = uint8(math.Round(255 * math.Pow(v, gamma)))
	}
	for i, pixel := range img.Pix {
		img.Pix[i] = lut[pixel]
	}
}

func softenComicColor(src *image.RGBA) *image.RGBA {
	b := src.Bounds()
	dst := image.NewRGBA(b)
	for y := 0; y < b.Dy(); y++ {
		for x := 0; x < b.Dx(); x++ {
			center := src.PixOffset(x, y)
			left, right := src.PixOffset(max(0, x-1), y), src.PixOffset(min(b.Dx()-1, x+1), y)
			top, bottom := src.PixOffset(x, max(0, y-1)), src.PixOffset(x, min(b.Dy()-1, y+1))
			for c := range 3 {
				sum := 8*int(src.Pix[center+c]) + int(src.Pix[left+c]) + int(src.Pix[right+c]) + int(src.Pix[top+c]) + int(src.Pix[bottom+c])
				dst.Pix[center+c] = uint8((sum + 6) / 12)
			}
			dst.Pix[center+3] = 255
		}
	}
	return dst
}
