package kobo

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/xJogger/fake-komga-115/internal/database"
)

func TestKoboUploadPathOwnershipAndLegacyFallback(t *testing.T) {
	service := &Service{UploadsDir: t.TempDir()}
	dir, err := service.CreateUploadDir("reader", "upload")
	if err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, "book.epub")
	if err := os.WriteFile(file, []byte("fixture"), 0o600); err != nil {
		t.Fatal(err)
	}
	// An unmarked absolute path is accepted when it identifies a file in the current root.
	if info, err := service.StatUpload("reader", file); err != nil || info.Size() != 7 {
		t.Fatalf("current absolute path: %v, %v", info, err)
	}
	other, err := service.CreateUploadDir("other", "upload")
	if err != nil {
		t.Fatal(err)
	}
	otherFile := filepath.Join(other, "book.epub")
	if err := os.WriteFile(otherFile, []byte("other reader"), 0o600); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(t.TempDir(), "book.epub")
	if err := os.WriteFile(outside, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, stored := range []string{
		"other/upload/book.epub",
		"reader/../other/book.epub",
		"/old/kobo-uploads/reader/../other/book.epub",
		`C:\old\kobo-uploads\other\book.epub`,
		"reader/upload/book.epub:stream",
		outside,
	} {
		if opened, err := service.OpenUpload("reader", stored); !errors.Is(err, os.ErrNotExist) {
			if opened != nil {
				opened.Close()
			}
			t.Errorf("accepted invalid upload path %q: %v", stored, err)
		}
		if err := service.RemoveUploadFiles("reader", "upload", stored); err != nil {
			t.Errorf("unsafe record prevented cleanup: %v", err)
		}
	}
	for _, name := range []string{file, otherFile, outside} {
		if _, err := os.Stat(name); err != nil {
			t.Fatalf("unrelated file was changed: %v", err)
		}
	}
	alias := filepath.Join(service.UploadsDir, "alias")
	if err := os.Symlink("reader", alias); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	if _, err := service.StatUpload("alias", "alias/upload/book.epub"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("user directory symlink was accepted: %v", err)
	}
	if err := os.Symlink(filepath.Dir(outside), filepath.Join(service.UploadsDir, "reader", "escape")); err != nil {
		t.Fatal(err)
	}
	if opened, err := service.OpenUpload("reader", "reader/escape/book.epub"); err == nil {
		opened.Close()
		t.Fatal("an upload resolved outside the user directory")
	}
	if err := service.RemoveUploadFiles("reader", "upload", "reader/escape/book.epub"); err == nil {
		t.Fatal("removal accepted a path outside the user directory")
	}
	if _, err := os.Stat(outside); err != nil {
		t.Fatalf("external file was changed: %v", err)
	}
}

func TestKoboUploadContentRevisionUsesPortablePaths(t *testing.T) {
	service := &Service{}
	upload := database.KoboUpload{UserID: "reader", Title: "Book", FilePath: "reader/upload/book.epub"}
	portable := service.uploadContentRevision(upload, "")
	for _, stored := range []string{
		"/old/data/kobo-uploads/reader/upload/book.epub",
		`C:\old\data\kobo-uploads\reader\upload\book.epub`,
	} {
		upload.FilePath = stored
		if got := service.uploadContentRevision(upload, ""); got != portable {
			t.Errorf("moving %q changed the portable revision", stored)
		}
		legacy := hashRevision(upload.Title, "", "", "", stored, "", "")
		if got := service.uploadContentRevision(upload, legacy); got != legacy {
			t.Errorf("moving %q changed the acknowledged revision", stored)
		}
	}
}
