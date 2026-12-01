package kobo

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path"
	"slices"
	"strings"

	"golang.org/x/net/html"
)

type EPUBMeta struct {
	Title, Summary, Language string
	Authors                  []string
	IsAlreadyKepub           bool
	Cover                    []byte
	CoverMediaType           string
}

type epubItem struct {
	ID         string `xml:"id,attr"`
	Href       string `xml:"href,attr"`
	MediaType  string `xml:"media-type,attr"`
	Properties string `xml:"properties,attr"`
}

type epubPackage struct {
	Metadata struct {
		Title    string   `xml:"title"`
		Authors  []string `xml:"creator"`
		Summary  string   `xml:"description"`
		Language string   `xml:"language"`
		Meta     []struct {
			Name    string `xml:"name,attr"`
			Content string `xml:"content,attr"`
		} `xml:"meta"`
	} `xml:"metadata"`
	Manifest []epubItem `xml:"manifest>item"`
	Spine    []struct {
		ID string `xml:"idref,attr"`
	} `xml:"spine>itemref"`
}

type textEPUB struct {
	files  map[string]*zip.File
	spine  map[string]epubItem
	cover  *zip.File
	meta   EPUBMeta
	koboJS bool
}

func readEPUBEntry(file *zip.File, maxBytes int64) ([]byte, error) {
	if file == nil {
		return nil, errors.New("missing EPUB entry")
	}
	if file.UncompressedSize64 > uint64(maxBytes) {
		return nil, fmt.Errorf("EPUB entry exceeds %d bytes", maxBytes)
	}
	r, err := file.Open()
	if err != nil {
		return nil, err
	}
	defer r.Close()
	data, err := io.ReadAll(io.LimitReader(r, maxBytes+1))
	if err == nil && int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("EPUB entry exceeds %d bytes", maxBytes)
	}
	return data, err
}

func epubHref(base, href string) string {
	u, err := url.Parse(href)
	if err != nil || u.IsAbs() || u.Host != "" || u.Path == "" {
		return ""
	}
	if strings.HasPrefix(u.Path, "/") {
		return strings.TrimPrefix(path.Clean(u.Path), "/")
	}
	name := path.Join(base, u.Path)
	if name == ".." || strings.HasPrefix(name, "../") {
		return ""
	}
	return name
}

func loadTextEPUB(files []*zip.File) (textEPUB, error) {
	e := textEPUB{files: make(map[string]*zip.File, len(files)), spine: make(map[string]epubItem)}
	for _, f := range files {
		if e.files[f.Name] != nil {
			return textEPUB{}, errors.New("duplicate EPUB entry")
		}
		e.files[f.Name] = f
		e.koboJS = e.koboJS || strings.EqualFold(path.Base(f.Name), "kobo.js")
	}
	container, err := readEPUBEntry(e.files["META-INF/container.xml"], 1<<20)
	if err != nil {
		return textEPUB{}, fmt.Errorf("read EPUB container: %w", err)
	}
	var root struct {
		Rootfiles []struct {
			Path string `xml:"full-path,attr"`
		} `xml:"rootfiles>rootfile"`
	}
	if err := xml.Unmarshal(container, &root); err != nil {
		return textEPUB{}, fmt.Errorf("parse EPUB container: %w", err)
	}
	if len(root.Rootfiles) == 0 {
		return textEPUB{}, errors.New("missing EPUB package path")
	}
	opfPath := root.Rootfiles[0].Path
	opf := e.files[opfPath]
	if opf == nil {
		opfPath = epubHref("", opfPath)
		opf = e.files[opfPath]
	}
	data, err := readEPUBEntry(opf, 8<<20)
	if err != nil {
		return textEPUB{}, fmt.Errorf("read EPUB package: %w", err)
	}
	var p epubPackage
	if err := xml.Unmarshal(data, &p); err != nil {
		return textEPUB{}, fmt.Errorf("parse EPUB package: %w", err)
	}
	base := path.Dir(opfPath)
	manifest := make(map[string]epubItem, len(p.Manifest))
	var coverID string
	for _, m := range p.Metadata.Meta {
		if strings.EqualFold(m.Name, "cover") {
			coverID = m.Content
			break
		}
	}
	var legacyCover epubItem
	for _, item := range p.Manifest {
		manifest[item.ID] = item
		if e.cover == nil && slices.Contains(strings.Fields(item.Properties), "cover-image") {
			e.cover = e.files[epubHref(base, item.Href)]
			e.meta.CoverMediaType = item.MediaType
		}
		if item.ID == coverID {
			legacyCover = item
		}
	}
	if e.cover == nil && legacyCover.ID != "" {
		e.cover = e.files[epubHref(base, legacyCover.Href)]
		e.meta.CoverMediaType = legacyCover.MediaType
	}
	for _, ref := range p.Spine {
		item := manifest[ref.ID]
		if item.MediaType != "application/xhtml+xml" && item.MediaType != "text/html" {
			continue
		}
		name := epubHref(base, item.Href)
		if e.files[name] == nil {
			return textEPUB{}, errors.New("missing EPUB spine entry")
		}
		e.spine[name] = item
	}
	e.meta.Title = strings.TrimSpace(p.Metadata.Title)
	e.meta.Summary = strings.TrimSpace(p.Metadata.Summary)
	e.meta.Language = strings.TrimSpace(p.Metadata.Language)
	for _, author := range p.Metadata.Authors {
		if author = strings.TrimSpace(author); author != "" {
			e.meta.Authors = append(e.meta.Authors, author)
		}
	}
	return e, nil
}

func (e textEPUB) hasKoboSpans(ctx context.Context) (bool, error) {
	for name := range e.spine {
		if err := ctx.Err(); err != nil {
			return false, err
		}
		data, err := readEPUBEntry(e.files[name], 16<<20)
		if err != nil {
			return false, err
		}
		tokenizer := html.NewTokenizer(bytes.NewReader(data))
		for {
			kind := tokenizer.Next()
			if kind == html.ErrorToken {
				if err := tokenizer.Err(); err != io.EOF {
					return false, err
				}
				break
			}
			if kind != html.StartTagToken && kind != html.SelfClosingTagToken {
				continue
			}
			token := tokenizer.Token()
			tag := strings.ToLower(token.Data)
			if tag != "span" && !strings.HasSuffix(tag, ":span") {
				continue
			}
			for _, attr := range token.Attr {
				if attr.Key == "class" && slices.Contains(strings.Fields(attr.Val), "koboSpan") {
					return true, nil
				}
			}
		}
	}
	return false, nil
}

func ExtractEPUBMetadata(epubPath string) (EPUBMeta, error) {
	zr, err := zip.OpenReader(epubPath)
	if err != nil {
		return EPUBMeta{}, err
	}
	defer zr.Close()
	e, err := loadTextEPUB(zr.File)
	if err != nil {
		return EPUBMeta{}, err
	}
	e.meta.IsAlreadyKepub = e.koboJS || strings.HasSuffix(strings.ToLower(epubPath), ".kepub.epub")
	if !e.meta.IsAlreadyKepub {
		e.meta.IsAlreadyKepub, err = e.hasKoboSpans(context.Background())
		if err != nil {
			return EPUBMeta{}, err
		}
	}
	if e.cover != nil {
		e.meta.Cover, err = readEPUBEntry(e.cover, 32<<20)
		if err != nil {
			return EPUBMeta{}, err
		}
	}
	return e.meta, nil
}

func ConvertTextEPUBToKepub(srcPath, dstPath string) error {
	return publishFile(dstPath, func(out *os.File) error {
		return WriteTextKepub(context.Background(), srcPath, out)
	})
}

// WriteTextKepub converts an EPUB into a caller-owned output stream.
func WriteTextKepub(ctx context.Context, srcPath string, out io.Writer) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	zr, err := zip.OpenReader(srcPath)
	if err != nil {
		return err
	}
	defer zr.Close()
	e, err := loadTextEPUB(zr.File)
	if err != nil {
		return err
	}
	hasSpans, err := e.hasKoboSpans(ctx)
	if err != nil {
		return err
	}
	zw := zip.NewWriter(out)
	if err := writeMimetype(zw); err != nil {
		return err
	}
	for _, entry := range zr.File {
		if err := ctx.Err(); err != nil {
			return err
		}
		if entry.Name == "mimetype" {
			continue
		}
		item, inSpine := e.spine[entry.Name]
		if hasSpans || !inSpine || slices.Contains(strings.Fields(item.Properties), "nav") {
			if err := zw.Copy(entry); err != nil {
				return err
			}
			continue
		}
		source, err := readEPUBEntry(entry, 16<<20)
		if err != nil {
			return err
		}
		if item.MediaType == "text/html" {
			source, err = htmlAsXHTML(source)
			if err != nil {
				return err
			}
		}
		w, err := zw.Create(entry.Name)
		if err != nil {
			return err
		}
		if err := wrapKoboText(w, source); err != nil {
			return fmt.Errorf("convert EPUB spine document: %w", err)
		}
	}
	return zw.Close()
}
