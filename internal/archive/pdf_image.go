package archive

import (
	"bytes"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"image/png"
	"math"

	"golang.org/x/image/ccitt"
)

const pdfFastPixels = 24_000_000

func pdfPixelSize(width, height, scale float64, longEdge, maxPixels int) (int, int, bool) {
	if width <= 0 || height <= 0 || math.IsNaN(width+height) || math.IsInf(width+height, 0) {
		return 0, 0, false
	}
	scale = min(scale, float64(longEdge)/max(width, height), math.Sqrt(float64(maxPixels)/width/height))
	w, h := max(1, int(math.Floor(width*scale))), max(1, int(math.Floor(height*scale)))
	return w, h, w <= maxPixels/h
}

func pdfBlank(index *pdfPageIndex) ([]byte, error) {
	width, height := index.Box[2]-index.Box[0], index.Box[3]-index.Box[1]
	if index.Rotate == 90 || index.Rotate == 270 {
		width, height = height, width
	}
	w, h, ok := pdfPixelSize(width, height, 1150/max(width, height), 1150, 1150*1150)
	if !ok {
		return nil, errPDFSyntax
	}
	img := image.NewGray(image.Rect(0, 0, w, h))
	draw.Draw(img, img.Bounds(), image.White, image.Point{}, draw.Src)
	return pdfJPEG(img, 88)
}

func (a *pdfAnalysis) extract(rotate int) ([]byte, string, error) {
	if a.image.stream == 0 {
		data, err := pdfBlank(&pdfPageIndex{Box: a.box, Rotate: rotate})
		return data, "image/jpeg", err
	}
	dict := a.image.value.(pdfDict)
	if dict["Mask"] != nil || (dict["SMask"] != nil && !pdfNameIs(dict["SMask"], "None")) ||
		(dict["ImageMask"] != nil && dict["ImageMask"] != false) || pdfParam(dict, "SMaskInData", 0) != 0 {
		return nil, "", errPDFSyntax
	}
	w, okW := a.imageInt(dict, "Width")
	h, okH := a.imageInt(dict, "Height")
	bits, okBits := a.imageInt(dict, "BitsPerComponent")
	if !okBits || !okW || !okH || w <= 0 || h <= 0 || w > pdfFastPixels/h {
		return nil, "", errPDFSyntax
	}
	filters, params, err := a.doc.streamFilters(dict, true)
	if err != nil || len(filters) == 0 {
		return nil, "", errPDFSyntax
	}
	last := len(filters) - 1
	space, palette, err := a.colorSpace(dict["ColorSpace"])
	if err != nil {
		return nil, "", err
	}
	channels := 1
	switch space {
	case "DeviceRGB":
		channels = 3
	case "DeviceCMYK":
		channels = 4
	}
	decode, err := a.doc.resolve(dict["Decode"])
	if err != nil {
		return nil, "", err
	}
	invert := false
	packed := bits == 1 || bits == 2 || bits == 4
	if decode != nil {
		limit := float64(1)
		if space == "Indexed" {
			if !packed && bits != 8 {
				return nil, "", errPDFSyntax
			}
			limit = float64((int(1) << bits) - 1)
		}
		if !pdfDefaultDecode(decode, channels, 0, limit) {
			invert = space == "DeviceGray" && bits == 1 && pdfDefaultDecode(decode, 1, 1, 0)
			if !invert {
				return nil, "", errPDFSyntax
			}
		}
	}
	if (filters[last] == "DCTDecode" || filters[last] == "DCT") &&
		(bits != 8 || space == "Indexed" || params[last]["ColorTransform"] != nil) {
		return nil, "", errPDFSyntax
	}
	_, data, err := a.doc.rawStream(a.image, true)
	if err != nil {
		return nil, "", err
	}
	for i, filter := range filters[:last] {
		data, err = pdfDecodeStream(data, filter, params[i])
		if err != nil {
			return nil, "", err
		}
	}
	var img image.Image
	switch filters[last] {
	case "DCTDecode", "DCT":
		config, err := jpeg.DecodeConfig(bytes.NewReader(data))
		if err != nil || config.Width != w || config.Height != h ||
			(space == "DeviceGray" && config.ColorModel != color.GrayModel) ||
			(space == "DeviceCMYK" && config.ColorModel != color.CMYKModel) ||
			(space == "DeviceRGB" && config.ColorModel != color.YCbCrModel && config.ColorModel != color.RGBAModel) ||
			!bytes.HasSuffix(bytes.TrimRightFunc(data, func(r rune) bool { return r <= 127 && pdfSpace(byte(r)) }), []byte{0xff, 0xd9}) {
			return nil, "", errPDFSyntax
		}
		if rotate == 0 {
			return data, "image/jpeg", nil
		}
		img, err = jpeg.Decode(bytes.NewReader(data))
		if err != nil {
			return nil, "", err
		}
		out, err := pdfJPEG(pdfRotate(img, rotate), 95)
		return out, "image/jpeg", err
	case "FlateDecode", "Fl":
		if space == "DeviceCMYK" || (bits != 8 && !(packed && channels == 1)) {
			return nil, "", errPDFSyntax
		}
		predictor := pdfParam(params[last], "Predictor", 1)
		if predictor != 1 && (pdfParam(params[last], "Columns", 1) != int64(w) ||
			pdfParam(params[last], "Colors", 1) != int64(channels) || pdfParam(params[last], "BitsPerComponent", 8) != int64(bits)) {
			return nil, "", errPDFSyntax
		}
		data, err = pdfDecodeStream(data, filters[last], params[last])
		if err != nil {
			return nil, "", err
		}
		rowBytes := (w*channels*bits + 7) / 8
		if len(data) != rowBytes*h {
			return nil, "", errPDFSyntax
		}
		if packed {
			pix := make([]byte, w*h)
			mask := byte((1 << bits) - 1)
			scale := 255 / mask
			for y := range h {
				row := data[y*rowBytes : (y+1)*rowBytes]
				for x := range w {
					bitOffset := x * bits
					sample := (row[bitOffset/8] >> uint(8-bits-bitOffset%8)) & mask
					if space == "DeviceGray" {
						if invert {
							sample ^= 1
						}
						sample *= scale
					}
					pix[y*w+x] = sample
				}
			}
			data = pix
		}
		rect := image.Rect(0, 0, w, h)
		switch space {
		case "DeviceGray":
			img = &image.Gray{Pix: data, Stride: w, Rect: rect}
		case "Indexed":
			for _, index := range data {
				if int(index) >= len(palette) {
					return nil, "", errPDFSyntax
				}
			}
			img = &image.Paletted{Pix: data, Stride: w, Rect: rect, Palette: palette}
		case "DeviceRGB":
			rgb := image.NewRGBA(rect)
			for i, j := 0, 0; i < len(data); i, j = i+3, j+4 {
				rgb.Pix[j], rgb.Pix[j+1], rgb.Pix[j+2], rgb.Pix[j+3] = data[i], data[i+1], data[i+2], 255
			}
			img = rgb
		}
	case "CCITTFaxDecode", "CCF":
		if bits != 1 || space != "DeviceGray" {
			return nil, "", errPDFSyntax
		}
		p := params[last]
		k, hasK := pdfInt(p["K"])
		if _, exists := p["K"]; exists && !hasK {
			return nil, "", errPDFSyntax
		}
		rows := pdfParam(p, "Rows", 0)
		if k > 0 || pdfParam(p, "Columns", 1728) != int64(w) || (rows != 0 && rows != int64(h)) ||
			pdfParam(p, "DamagedRowsBeforeError", 0) != 0 {
			return nil, "", errPDFSyntax
		}
		mode := ccitt.Group3
		if k < 0 {
			mode = ccitt.Group4
		}
		gray := image.NewGray(image.Rect(0, 0, w, h))
		err := ccitt.DecodeIntoGray(gray, bytes.NewReader(data), ccitt.MSB, mode, &ccitt.Options{
			Align: p["EncodedByteAlign"] == true, Invert: invert != (p["BlackIs1"] == true),
		})
		if err != nil {
			return nil, "", err
		}
		img = gray
	default:
		return nil, "", errPDFSyntax
	}
	var out bytes.Buffer
	encoder := png.Encoder{CompressionLevel: png.BestSpeed}
	err = encoder.Encode(&out, pdfRotate(img, rotate))
	return out.Bytes(), "image/png", err
}

func (a *pdfAnalysis) imageInt(dict pdfDict, key string) (int, bool) {
	value, err := a.doc.resolve(dict[key])
	n, ok := pdfInt(value)
	return int(n), err == nil && ok && n >= 0 && n <= pdfFastPixels
}

func pdfDefaultDecode(v any, channels int, low, high float64) bool {
	values, ok := v.(pdfArray)
	if !ok || len(values) != channels*2 {
		return false
	}
	for i := 0; i < len(values); i += 2 {
		a, okA := pdfNumber(values[i])
		b, okB := pdfNumber(values[i+1])
		if !okA || !okB || a != low || b != high {
			return false
		}
	}
	return true
}

func (a *pdfAnalysis) colorSpace(v any) (pdfName, color.Palette, error) {
	v, err := a.doc.resolve(v)
	if err != nil {
		return "", nil, err
	}
	var spaces pdfDict
	if resources := a.resources["ColorSpace"]; resources != nil {
		spaces, err = a.doc.dictionary(resources)
		if err != nil {
			return "", nil, err
		}
	}
	if name, ok := v.(pdfName); ok {
		if spaces[string(name)] != nil {
			v, err = a.doc.resolve(spaces[string(name)])
			if err != nil {
				return "", nil, err
			}
		}
	}
	if name, ok := v.(pdfName); ok {
		switch name {
		case "DeviceGray", "DeviceRGB", "DeviceCMYK":
			if spaces["Default"+string(name[6:])] == nil {
				return name, nil, nil
			}
		}
		return "", nil, errPDFSyntax
	}
	values, ok := v.(pdfArray)
	if !ok || len(values) != 4 || !pdfNameIs(values[0], "Indexed") {
		return "", nil, errPDFSyntax
	}
	base, err := a.doc.resolve(values[1])
	channels := 1
	switch {
	case pdfNameIs(base, "DeviceRGB") && spaces["DefaultRGB"] == nil:
		channels = 3
	case pdfNameIs(base, "DeviceGray") && spaces["DefaultGray"] == nil:
	default:
		return "", nil, errPDFSyntax
	}
	last, ok := pdfInt(values[2])
	if err != nil || !ok || last < 0 || last > 255 {
		return "", nil, errPDFSyntax
	}
	var raw []byte
	switch lookup := values[3].(type) {
	case pdfString:
		raw = []byte(lookup)
	case pdfRef:
		obj, err := a.doc.object(lookup)
		if err != nil {
			return "", nil, err
		}
		if str, ok := obj.value.(pdfString); ok {
			raw = []byte(str)
		} else {
			raw, err = a.doc.streamBytes(obj, true)
			if err != nil {
				return "", nil, err
			}
		}
	default:
		return "", nil, errPDFSyntax
	}
	if len(raw) < int(last+1)*channels {
		return "", nil, errPDFSyntax
	}
	palette := make(color.Palette, last+1)
	for i := range palette {
		if channels == 1 {
			palette[i] = color.Gray{Y: raw[i]}
		} else {
			palette[i] = color.RGBA{R: raw[i*3], G: raw[i*3+1], B: raw[i*3+2], A: 255}
		}
	}
	return "Indexed", palette, nil
}

func pdfRotate(img image.Image, rotate int) image.Image {
	if rotate == 0 {
		return img
	}
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	if rotate == 90 || rotate == 270 {
		w, h = h, w
	}
	out := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			var sx, sy int
			switch rotate {
			case 90:
				sx, sy = y, b.Dy()-1-x
			case 180:
				sx, sy = b.Dx()-1-x, b.Dy()-1-y
			case 270:
				sx, sy = b.Dx()-1-y, x
			}
			out.Set(x, y, img.At(b.Min.X+sx, b.Min.Y+sy))
		}
	}
	return out
}

func pdfJPEG(img image.Image, quality int) ([]byte, error) {
	var out bytes.Buffer
	err := jpeg.Encode(&out, img, &jpeg.Options{Quality: quality})
	return out.Bytes(), err
}
