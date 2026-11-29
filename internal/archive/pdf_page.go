package archive

import (
	"bytes"
	"errors"
	"io"
	"math"
)

const (
	pdfIndexVersion        = 1
	pdfIndexRangeBlockSize = 256 << 10
	pdfEagerIndexMaxBlocks = 4
	pdfPageTreeMaxDepth    = 64
)

var errPDFScatteredPages = errors.New("PDF page tree spans too many blocks for eager indexing")

type pdfPageIndex struct {
	Version    int    `json:"v"`
	Lazy       bool   `json:"lazy,omitempty"`
	Object     int    `json:"object,omitempty"`
	Generation int    `json:"generation,omitempty"`
	Rotate     int    `json:"rotate,omitempty"`
	Box        pdfBox `json:"box,omitempty"`
}

type pdfBox [4]float64

func (d *pdfDocument) box(v any) (pdfBox, bool) {
	value, err := d.resolve(v)
	a, ok := value.(pdfArray)
	var box pdfBox
	if err != nil || !ok || len(a) != len(box) {
		return box, false
	}
	for i, v := range a {
		v, err := d.resolve(v)
		n, ok := pdfNumber(v)
		if err != nil || !ok || math.Abs(n) > 1e9 {
			return pdfBox{}, false
		}
		box[i] = n
	}
	box[0], box[2] = min(box[0], box[2]), max(box[0], box[2])
	box[1], box[3] = min(box[1], box[3]), max(box[1], box[3])
	return box, box[2] > box[0] && box[3] > box[1]
}

type pdfInherited struct {
	media, crop, rotation any
}

func (inherited pdfInherited) withNode(node pdfDict) pdfInherited {
	if v := node["MediaBox"]; v != nil {
		inherited.media = v
	}
	if v := node["CropBox"]; v != nil {
		inherited.crop = v
	}
	if v := node["Rotate"]; v != nil {
		inherited.rotation = v
	}
	return inherited
}

func (d *pdfDocument) buildPageIndex(ref pdfRef, inherited pdfInherited) pdfPageIndex {
	index := pdfPageIndex{Version: pdfIndexVersion, Object: ref.number, Generation: ref.generation}
	box, ok := d.box(inherited.media)
	if ok && inherited.crop != nil {
		if crop, valid := d.box(inherited.crop); valid {
			box = pdfBox{max(box[0], crop[0]), max(box[1], crop[1]), min(box[2], crop[2]), min(box[3], crop[3])}
		} else {
			ok = false
		}
	}
	if v, err := d.resolve(inherited.rotation); err == nil && v != nil {
		if angle, valid := pdfInt(v); valid && angle%90 == 0 {
			index.Rotate = int((angle%360 + 360) % 360)
		} else {
			ok = false
		}
	} else if err != nil {
		ok = false
	}
	if ok {
		index.Box = box
	}
	return index
}

func (d *pdfDocument) pageIndex() ([]PageEntry, error) {
	root, err := d.dictionary(d.root)
	if err != nil {
		return nil, err
	}
	pagesRef, ok := root["Pages"].(pdfRef)
	if !ok {
		return nil, errPDFSyntax
	}
	rootPages, err := d.dictionary(pagesRef)
	if err != nil {
		return nil, err
	}
	if !pdfNameIs(rootPages["Type"], "Pages") {
		return nil, errPDFSyntax
	}
	blocks := make(map[int64]struct{})
	d.trackPageBlock(blocks, pagesRef)
	entries, err := d.walkPageIndex(pagesRef, blocks)
	if err == errPDFScatteredPages {
		return d.lazyPageIndex(pagesRef, rootPages)
	}
	return entries, err
}

func (d *pdfDocument) trackPageBlock(blocks map[int64]struct{}, ref pdfRef) {
	loc := d.xref[ref.number]
	switch loc.kind {
	case 1:
		blocks[loc.offset/pdfIndexRangeBlockSize] = struct{}{}
	case 2:
		blocks[-loc.offset] = struct{}{}
	}
}

func (d *pdfDocument) walkPageIndex(pagesRef pdfRef, blocks map[int64]struct{}) ([]PageEntry, error) {
	var entries []PageEntry
	visited := make(map[pdfRef]bool)
	var walk func(pdfRef, pdfInherited, int) error
	walk = func(ref pdfRef, inherited pdfInherited, depth int) error {
		if depth > pdfPageTreeMaxDepth || visited[ref] || len(visited) >= pdfMaxObjects || len(entries) >= pdfMaxPages {
			return errPDFSyntax
		}
		visited[ref] = true
		node, err := d.dictionary(ref)
		if err != nil {
			return err
		}
		inherited = inherited.withNode(node)
		switch {
		case pdfNameIs(node["Type"], "Page"):
			entry := newPDFPageEntry(len(entries) + 1)
			*entry.PDF = d.buildPageIndex(ref, inherited)
			entries = append(entries, entry)
		case pdfNameIs(node["Type"], "Pages"):
			v, err := d.resolve(node["Kids"])
			if err != nil {
				return err
			}
			kids, ok := v.(pdfArray)
			if !ok {
				return errPDFSyntax
			}
			if blocks != nil {
				// Inspect sibling locations before opening any of their objects.
				for _, v := range kids {
					if kid, ok := v.(pdfRef); ok {
						d.trackPageBlock(blocks, kid)
					}
				}
				if len(blocks) > pdfEagerIndexMaxBlocks {
					return errPDFScatteredPages
				}
			}
			for _, v := range kids {
				kid, ok := v.(pdfRef)
				if !ok {
					return errPDFSyntax
				}
				if err := walk(kid, inherited, depth+1); err != nil {
					return err
				}
			}
		default:
			return errPDFSyntax
		}
		return nil
	}
	err := walk(pagesRef, pdfInherited{}, 0)
	return entries, err
}

func (d *pdfDocument) lazyPageIndex(pagesRef pdfRef, rootPages pdfDict) ([]PageEntry, error) {
	value, countErr := d.resolve(rootPages["Count"])
	count, ok := pdfInt(value)
	if countErr == nil && ok && count >= 1 && count <= pdfMaxPages {
		value, err := d.resolve(rootPages["Kids"])
		if kids, ok := value.(pdfArray); err == nil && ok && len(kids) > 0 {
			first, err := d.pageAt(1)
			if err == nil && d.reader.err == nil {
				entries := make([]PageEntry, count)
				for i := range entries {
					entries[i] = newPDFPageEntry(i + 1)
					entries[i].PDF.Lazy = i != 0
				}
				*entries[0].PDF = first
				return entries, nil
			}
		}
	}
	if d.reader.err != nil {
		return nil, d.reader.err
	}
	return d.walkPageIndex(pagesRef, nil)
}

func (d *pdfDocument) pageAt(number int) (pdfPageIndex, error) {
	if number < 1 || number > pdfMaxPages {
		return pdfPageIndex{}, errPDFSyntax
	}
	root, err := d.dictionary(d.root)
	if err != nil {
		return pdfPageIndex{}, err
	}
	ref, ok := root["Pages"].(pdfRef)
	if !ok {
		return pdfPageIndex{}, errPDFSyntax
	}
	node, err := d.dictionary(ref)
	if err != nil {
		return pdfPageIndex{}, err
	}
	remaining := int64(number)
	visited := make(map[pdfRef]bool)
	var inherited pdfInherited
descend:
	for depth := 0; depth < pdfPageTreeMaxDepth; depth++ {
		if visited[ref] || !pdfNameIs(node["Type"], "Pages") {
			return pdfPageIndex{}, errPDFSyntax
		}
		visited[ref] = true
		inherited = inherited.withNode(node)
		value, err := d.resolve(node["Kids"])
		if err != nil {
			return pdfPageIndex{}, err
		}
		kids, ok := value.(pdfArray)
		if !ok || len(kids) == 0 {
			return pdfPageIndex{}, errPDFSyntax
		}

		// In a flat node, looking up the selected leaf avoids reading its siblings.
		value, err = d.resolve(node["Count"])
		count, ok := pdfInt(value)
		if err == nil && ok && count == int64(len(kids)) && remaining <= count {
			if kid, ok := kids[remaining-1].(pdfRef); ok && !visited[kid] {
				leaf, err := d.dictionary(kid)
				if err == nil && pdfNameIs(leaf["Type"], "Page") {
					return d.buildPageIndex(kid, inherited.withNode(leaf)), nil
				}
			}
		}
		if d.reader.err != nil {
			return pdfPageIndex{}, d.reader.err
		}

		for _, value := range kids {
			kid, ok := value.(pdfRef)
			if !ok || visited[kid] {
				return pdfPageIndex{}, errPDFSyntax
			}
			child, err := d.dictionary(kid)
			if err != nil {
				return pdfPageIndex{}, err
			}
			switch {
			case pdfNameIs(child["Type"], "Page"):
				if remaining == 1 {
					return d.buildPageIndex(kid, inherited.withNode(child)), nil
				}
				remaining--
			case pdfNameIs(child["Type"], "Pages"):
				value, err := d.resolve(child["Count"])
				count, ok := pdfInt(value)
				if err != nil || !ok || count < 0 {
					return pdfPageIndex{}, errPDFSyntax
				}
				if remaining <= count {
					ref, node = kid, child
					continue descend
				}
				remaining -= count
			default:
				return pdfPageIndex{}, errPDFSyntax
			}
		}
		break
	}
	return pdfPageIndex{}, errPDFSyntax
}

type pdfMatrix [6]float64

var pdfIdentity = pdfMatrix{1, 0, 0, 1, 0, 0}

func (m pdfMatrix) concat(n pdfMatrix) pdfMatrix {
	return pdfMatrix{
		m[0]*n[0] + m[2]*n[1], m[1]*n[0] + m[3]*n[1],
		m[0]*n[2] + m[2]*n[3], m[1]*n[2] + m[3]*n[3],
		m[0]*n[4] + m[2]*n[5] + m[4], m[1]*n[4] + m[3]*n[5] + m[5],
	}
}

func (m pdfMatrix) rect(b pdfBox) (pdfBox, bool) {
	// A sheared, reflected or reoriented placement needs the renderer.
	if m[1] != 0 || m[2] != 0 || m[0] <= 0 || m[3] <= 0 {
		return pdfBox{}, false
	}
	return pdfBox{
		m[0]*b[0] + m[4], m[3]*b[1] + m[5], m[0]*b[2] + m[4], m[3]*b[3] + m[5],
	}, true
}

func (b pdfBox) contains(other pdfBox, tolerance float64) bool {
	return b[0] <= other[0]+tolerance && b[1] <= other[1]+tolerance &&
		b[2] >= other[2]-tolerance && b[3] >= other[3]-tolerance
}

type pdfAnalysis struct {
	doc                 *pdfDocument
	box                 pdfBox
	image               pdfObject
	resources           pdfDict
	forms               map[pdfRef]bool
	decoded, operations int
}

func (d *pdfDocument) analyzePage(index *pdfPageIndex) (*pdfAnalysis, error) {
	if index.Box[2] <= index.Box[0] || index.Box[3] <= index.Box[1] {
		return nil, errPDFSyntax
	}
	page, err := d.dictionary(pdfRef{index.Object, index.Generation})
	if err != nil || !pdfNameIs(page["Type"], "Page") || page["Annots"] != nil || page["Group"] != nil {
		return nil, errPDFSyntax
	}
	if unit, err := d.resolve(page["UserUnit"]); err != nil || unit != nil {
		if n, ok := pdfNumber(unit); err != nil || !ok || n != 1 {
			return nil, errPDFSyntax
		}
	}
	a := &pdfAnalysis{doc: d, box: index.Box, forms: make(map[pdfRef]bool)}
	if page["Contents"] == nil {
		return a, nil
	}
	var resources pdfDict
	for node, depth := page, 0; ; depth++ {
		if node["Resources"] != nil {
			resources, err = d.dictionary(node["Resources"])
			if err != nil {
				return nil, err
			}
			break
		}
		if node["Parent"] == nil {
			break
		}
		if depth >= 64 {
			return nil, errPDFSyntax
		}
		node, err = d.dictionary(node["Parent"])
		if err != nil {
			return nil, err
		}
	}
	objects, err := d.pageContents(page["Contents"])
	if err != nil {
		return nil, err
	}
	if err := a.contents(objects, resources, pdfIdentity); err != nil {
		return nil, err
	}
	return a, nil
}

func (d *pdfDocument) pageContents(contents any) ([]pdfObject, error) {
	if ref, ok := contents.(pdfRef); ok {
		obj, err := d.object(ref)
		if err != nil {
			return nil, err
		}
		if obj.stream != 0 {
			return []pdfObject{obj}, nil
		}
		contents = obj.value
	}
	a, ok := contents.(pdfArray)
	if !ok || len(a) > 256 {
		return nil, errPDFSyntax
	}
	var objects []pdfObject
	for _, v := range a {
		ref, ok := v.(pdfRef)
		if !ok {
			return nil, errPDFSyntax
		}
		obj, err := d.object(ref)
		if err != nil {
			return nil, err
		}
		objects = append(objects, obj)
	}
	return objects, nil
}

func (a *pdfAnalysis) contents(objects []pdfObject, resources pdfDict, matrix pdfMatrix) error {
	// A /Contents array is one logical stream. Preserve graphics state and
	// operands across its individual stream boundaries.
	var parts []io.Reader
	for _, obj := range objects {
		raw, err := a.doc.streamBytes(obj, true)
		if err != nil {
			return err
		}
		a.decoded += len(raw)
		if a.decoded > 16<<20 {
			return ErrPageTooLarge
		}
		parts = append(parts, bytes.NewReader(raw), bytes.NewReader([]byte{'\n'}))
	}
	l := newPDFLexer(io.MultiReader(parts...), 0)
	var operands []any
	var stack []pdfMatrix
	var rectangle pdfBox
	var hasRect, clipping bool
	for {
		token, err := l.token()
		if err == io.EOF && len(operands) == 0 && len(stack) == 0 && !hasRect {
			return nil
		}
		if err != nil {
			return errPDFSyntax
		}
		a.operations++
		if a.operations > 100_000 {
			return ErrPageTooLarge
		}
		val, err := l.parse(token, 0)
		if err != nil {
			return err
		}
		op, isOperator := val.(pdfWord)
		if !isOperator {
			operands = append(operands, val)
			if len(operands) > 32 {
				return errPDFSyntax
			}
			continue
		}
		if hasRect && op != "W" && op != "W*" && op != "n" {
			return errPDFSyntax
		}
		switch op {
		case "q":
			if len(operands) != 0 || len(stack) >= 64 {
				return errPDFSyntax
			}
			stack = append(stack, matrix)
		case "Q":
			if len(operands) != 0 || len(stack) == 0 {
				return errPDFSyntax
			}
			matrix, stack = stack[len(stack)-1], stack[:len(stack)-1]
		case "cm":
			var newMatrix pdfMatrix
			if !pdfNumbers(operands, newMatrix[:]) {
				return errPDFSyntax
			}
			matrix = matrix.concat(newMatrix)
		case "re":
			if !pdfNumbers(operands, rectangle[:]) {
				return errPDFSyntax
			}
			rectangle[2] += rectangle[0]
			rectangle[3] += rectangle[1]
			rectangle[0], rectangle[2] = min(rectangle[0], rectangle[2]), max(rectangle[0], rectangle[2])
			rectangle[1], rectangle[3] = min(rectangle[1], rectangle[3]), max(rectangle[1], rectangle[3])
			hasRect = true
		case "W", "W*":
			if !hasRect || clipping || len(operands) != 0 {
				return errPDFSyntax
			}
			clipping = true
		case "n":
			if len(operands) != 0 {
				return errPDFSyntax
			}
			if clipping {
				clip, ok := matrix.rect(rectangle)
				if !ok || !clip.contains(a.box, 0.001) {
					return errPDFSyntax
				}
			}
			hasRect, clipping = false, false
		case "Do":
			if len(operands) != 1 {
				return errPDFSyntax
			}
			name, ok := operands[0].(pdfName)
			if !ok {
				return errPDFSyntax
			}
			if err := a.xobject(name, resources, matrix); err != nil {
				return err
			}
		case "gs":
			if len(operands) != 1 {
				return errPDFSyntax
			}
			name, ok := operands[0].(pdfName)
			if !ok || !a.doc.safeImageGraphicsState(resources, name) {
				return errPDFSyntax
			}
		case "BT", "ET", "BMC", "BDC", "EMC", "MP", "DP", "i", "ri", "g", "G", "rg", "RG", "k", "K", "cs", "CS", "sc", "SC", "scn", "SCN", "w", "J", "j", "M", "d", "Tc", "Tw", "Tz", "TL", "Tf", "Tr", "Ts", "Td", "TD", "Tm", "T*":
			// Non-painting state setup is harmless, barring optional content.
			if op == "BMC" || op == "BDC" {
				if len(operands) == 0 || pdfNameIs(operands[0], "OC") {
					return errPDFSyntax
				}
			}
		default:
			// Includes all text-showing, vector painting and inline image operators.
			return errPDFSyntax
		}
		operands = operands[:0]
	}
}

func (d *pdfDocument) safeImageGraphicsState(resources pdfDict, name pdfName) bool {
	states, err := d.dictionary(resources["ExtGState"])
	if err != nil {
		return false
	}
	state, err := d.dictionary(states[string(name)])
	if err != nil {
		return false
	}
	for key, value := range state {
		value, err := d.resolve(value)
		if err != nil || !safePDFGraphicsStateValue(key, value) {
			return false
		}
	}
	return true
}

func safePDFGraphicsStateValue(key string, value any) bool {
	switch key {
	case "Type":
		return pdfNameIs(value, "ExtGState")
	case "CA", "ca":
		n, ok := pdfNumber(value)
		return ok && n == 1
	case "BM":
		return pdfNameIs(value, "Normal")
	case "SMask":
		return pdfNameIs(value, "None")
	case "AIS":
		return value == false
	case "SA":
		_, ok := value.(bool)
		return ok
	case "LW", "ML":
		n, ok := pdfNumber(value)
		return ok && n >= 0
	case "LC", "LJ":
		n, ok := pdfInt(value)
		return ok && n >= 0 && n <= 2
	case "RI":
		intent, _ := value.(pdfName)
		return intent == "AbsoluteColorimetric" || intent == "RelativeColorimetric" ||
			intent == "Perceptual" || intent == "Saturation"
	default:
		return false
	}
}

func pdfNumbers(operands []any, out []float64) bool {
	if len(operands) != len(out) {
		return false
	}
	for i, v := range operands {
		n, ok := pdfNumber(v)
		if !ok || math.Abs(n) > 1e9 {
			return false
		}
		out[i] = n
	}
	return true
}

func (a *pdfAnalysis) xobject(name pdfName, resources pdfDict, matrix pdfMatrix) error {
	xobjects, err := a.doc.dictionary(resources["XObject"])
	if err != nil {
		return err
	}
	ref, ok := xobjects[string(name)].(pdfRef)
	if !ok {
		return errPDFSyntax
	}
	obj, err := a.doc.object(ref)
	if err != nil {
		return err
	}
	dict, ok := obj.value.(pdfDict)
	if !ok || obj.stream == 0 || dict["OC"] != nil {
		return errPDFSyntax
	}
	switch {
	case pdfNameIs(dict["Subtype"], "Image"):
		if a.image.stream != 0 {
			return errPDFSyntax
		}
		placement, ok := matrix.rect(pdfBox{0, 0, 1, 1})
		// Permit sub-point rounding in full-page placements. Keep the tolerance
		// proportional on tiny pages and keep actual clipping checks strict.
		tolerance := min(0.5, 0.005*min(a.box[2]-a.box[0], a.box[3]-a.box[1]))
		if !ok || !placement.contains(a.box, tolerance) || !a.box.contains(placement, tolerance) {
			return errPDFSyntax
		}
		a.image, a.resources = obj, resources
	case pdfNameIs(dict["Subtype"], "Form"):
		if len(a.forms) >= 16 || a.forms[ref] || dict["Group"] != nil || dict["Ref"] != nil {
			return errPDFSyntax
		}
		a.forms[ref] = true
		defer delete(a.forms, ref)
		if dict["Matrix"] != nil {
			value, err := a.doc.resolve(dict["Matrix"])
			numbers, ok := value.(pdfArray)
			var transform pdfMatrix
			if err != nil || !ok || !pdfNumbers(numbers, transform[:]) {
				return errPDFSyntax
			}
			matrix = matrix.concat(transform)
		}
		box, boxed := a.doc.box(dict["BBox"])
		clip, flat := matrix.rect(box)
		if !boxed || !flat || !clip.contains(a.box, 0.001) {
			return errPDFSyntax
		}
		if dict["Resources"] != nil {
			resources, err = a.doc.dictionary(dict["Resources"])
			if err != nil {
				return err
			}
		}
		return a.contents([]pdfObject{obj}, resources, matrix)
	default:
		return errPDFSyntax
	}
	return nil
}
