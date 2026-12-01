package thumbnail

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"image"
	"image/jpeg"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/xJogger/fake-komga-115/internal/importedcover"
)

func TestLargeImportedJPEGUsesDiskDerivative(t *testing.T) {
	service := &Service{importedCoversDir: t.TempDir()}
	imageData := image.NewRGBA(image.Rect(0, 0, 800, 1600))
	var raw bytes.Buffer
	if err := jpeg.Encode(&raw, imageData, &jpeg.Options{Quality: 95}); err != nil {
		t.Fatal(err)
	}
	ref := fmt.Sprintf("%x.jpg", sha256.Sum256(raw.Bytes()))
	original, _ := importedcover.Path(service.importedCoversDir, ref)
	if err := os.MkdirAll(filepath.Dir(original), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(original, raw.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	var group sync.WaitGroup
	results := make([]Data, 8)
	for i := range results {
		group.Go(func() { results[i] = service.importedCover(ref) })
	}
	group.Wait()
	path, _ := importedcover.ThumbnailPath(service.importedCoversDir, ref)
	cached, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, result := range results {
		if result.MediaType != "image/jpeg" || !bytes.Equal(result.Bytes, cached) {
			t.Fatal("concurrent requests did not receive the same JPEG")
		}
	}
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(cached))
	if err != nil || cfg.Width != 210 || cfg.Height != 420 || len(cached) >= raw.Len() {
		t.Fatalf("derivative is %dx%d, %d bytes; original is %d bytes, decode error %v",
			cfg.Width, cfg.Height, len(cached), raw.Len(), err)
	}
	stamp := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	if err := os.Chtimes(path, stamp, stamp); err != nil {
		t.Fatal(err)
	}
	if data := service.importedCover(ref); !bytes.Equal(data.Bytes, cached) {
		t.Fatal("disk cache miss")
	}
	if info, err := os.Stat(path); err != nil || !info.ModTime().Equal(stamp) {
		t.Fatal("cache hit rewrote the derived cover")
	}
	if data, err := os.ReadFile(original); err != nil || !bytes.Equal(data, raw.Bytes()) {
		t.Fatal("original imported cover changed")
	}
}
