package kobo

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/xJogger/fake-komga-115/internal/database"
)

const uploadsDirName = "kobo-uploads"

// uploadRelative resolves stored path syntax without consulting the old disk.
// Paths without the legacy marker are accepted only if they already refer to
// the current upload root (including its physical location behind a symlink).
func (s *Service) uploadRelative(userID, stored string) (string, error) {
	rel := strings.ReplaceAll(stored, "\\", "/")
	absolute := strings.HasPrefix(rel, "/") ||
		(len(rel) >= 3 && rel[1:3] == ":/" && strings.ContainsRune("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ", rune(rel[0])))
	if absolute {
		for _, part := range strings.Split(rel, "/") {
			if part == "." || part == ".." {
				return "", fs.ErrNotExist
			}
		}
		if marker := "/" + uploadsDirName + "/"; strings.Contains(rel, marker) {
			rel = rel[strings.LastIndex(rel, marker)+len(marker):]
		} else {
			name := filepath.FromSlash(rel)
			if !filepath.IsAbs(name) {
				return "", fs.ErrNotExist
			}
			for _, root := range []string{s.UploadsDir, resolvedUploadRoot(s.UploadsDir)} {
				if root == "" {
					continue
				}
				root, err := filepath.Abs(root)
				if err != nil {
					continue
				}
				if candidate, err := filepath.Rel(root, name); err == nil && filepath.IsLocal(candidate) {
					rel = filepath.ToSlash(candidate)
					break
				}
			}
		}
	} else if rel != stored {
		return "", fs.ErrNotExist
	}
	owner, file, ok := strings.Cut(rel, "/")
	if !ok || owner != userID || !validUploadSegment(userID) || !fs.ValidPath(rel) || strings.ContainsAny(rel, ":\x00") {
		return "", fs.ErrNotExist
	}
	if _, err := filepath.Localize(file); err != nil {
		return "", fs.ErrNotExist
	}
	return rel, nil
}

func resolvedUploadRoot(dir string) string {
	resolved, _ := filepath.EvalSymlinks(dir)
	return resolved
}

func validUploadSegment(segment string) bool {
	return segment != "." && fs.ValidPath(segment) && !strings.ContainsAny(segment, "/\\:\x00")
}

func (s *Service) userUploadRoot(userID string, create bool) (*os.Root, error) {
	if !validUploadSegment(userID) {
		return nil, fs.ErrNotExist
	}
	root, err := os.OpenRoot(s.UploadsDir)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	if create {
		if err := root.Mkdir(userID, 0o700); err != nil && !errors.Is(err, fs.ErrExist) {
			return nil, err
		}
	}
	info, err := root.Lstat(userID)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, fs.ErrNotExist
	}
	userRoot, err := root.OpenRoot(userID)
	if err != nil {
		return nil, err
	}
	opened, err := userRoot.Stat(".")
	if err != nil || !os.SameFile(info, opened) {
		userRoot.Close()
		return nil, fs.ErrNotExist
	}
	return userRoot, nil
}

// CreateUploadDir creates a private directory for a new upload.
func (s *Service) CreateUploadDir(userID, uploadID string) (string, error) {
	if !validUploadSegment(uploadID) {
		return "", fs.ErrNotExist
	}
	root, err := s.userUploadRoot(userID, true)
	if err != nil {
		return "", err
	}
	defer root.Close()
	if err := root.Mkdir(uploadID, 0o700); err != nil {
		return "", err
	}
	return filepath.Join(root.Name(), uploadID), nil
}

func (s *Service) uploadFile(userID, stored string) (*os.Root, string, error) {
	rel, err := s.uploadRelative(userID, stored)
	if err != nil {
		return nil, "", err
	}
	root, err := s.userUploadRoot(userID, false)
	return root, filepath.FromSlash(strings.TrimPrefix(rel, userID+"/")), err
}

// OpenUpload opens an upload within its owning user's directory.
func (s *Service) OpenUpload(userID, stored string) (*os.File, error) {
	root, name, err := s.uploadFile(userID, stored)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	return root.Open(name)
}

// StatUpload reports disk usage within the owning user's directory.
func (s *Service) StatUpload(userID, stored string) (fs.FileInfo, error) {
	root, name, err := s.uploadFile(userID, stored)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	info, err := root.Stat(name)
	if err == nil && !info.Mode().IsRegular() {
		return nil, fs.ErrNotExist
	}
	return info, err
}

// RemoveUploadFiles removes only the listed files and their empty upload directory.
func (s *Service) RemoveUploadFiles(userID, uploadID string, paths ...string) error {
	root, err := s.userUploadRoot(userID, false)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer root.Close()
	var cleanup error
	for _, stored := range paths {
		rel, err := s.uploadRelative(userID, stored)
		if err != nil {
			continue
		}
		name := filepath.FromSlash(strings.TrimPrefix(rel, userID+"/"))
		if err := root.Remove(name); err != nil && !errors.Is(err, fs.ErrNotExist) {
			cleanup = errors.Join(cleanup, err)
		}
		dir := filepath.Dir(name)
		if dir != "." && filepath.Base(dir) == dir && (dir == uploadID || strings.HasPrefix(dir, "book-")) {
			_ = root.Remove(dir)
		}
	}
	return cleanup
}

// UploadedBook pairs a stored upload with access to its current files.
type UploadedBook struct {
	database.KoboUpload
	service *Service
}

func (s *Service) UploadedBook(upload database.KoboUpload) UploadedBook {
	return UploadedBook{KoboUpload: upload, service: s}
}

// DownloadSize reports the served file size for a Kobo metadata response.
func (u UploadedBook) DownloadSize() int64 {
	if u.service != nil {
		if info, err := u.service.StatUpload(u.UserID, u.DownloadPath()); err == nil {
			return info.Size()
		}
	}
	return u.SizeBytes
}

func (s *Service) uploadContentRevision(u database.KoboUpload, previous string) string {
	fields := []string{u.Title, u.Authors, u.Summary, u.Language, u.FilePath, u.KepubPath, u.CoverPath}
	// Existing devices may already have acknowledged the hash of the stored absolute paths.
	if previous != "" && previous == hashRevision(fields...) {
		return previous
	}
	paths := fields[4:]
	for i, stored := range paths {
		if rel, err := s.uploadRelative(u.UserID, stored); err == nil {
			paths[i] = rel
		}
	}
	return hashRevision(fields...)
}
