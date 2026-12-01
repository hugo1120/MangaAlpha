package httpserver

import (
	"crypto/rand"
	"database/sql"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/xJogger/fake-komga-115/internal/database"
	"github.com/xJogger/fake-komga-115/internal/kobo"
)

const (
	koboMiB               = 1 << 20
	koboGiB               = 1 << 30
	koboMultipartOverhead = 1 << 20
)

var errKoboQuota = errors.New("Kobo upload quota exceeded")

func (s *Server) koboUploadLimits(r *http.Request) (maxBook, quota int64) {
	return s.store.Int64Setting(r.Context(), "kobo_upload_max_book_mib", 200) * koboMiB,
		s.store.Int64Setting(r.Context(), "kobo_upload_user_quota_gib", 5) * koboGiB
}

func koboUploadDTO(u database.KoboUpload) map[string]any {
	return map[string]any{
		"id": u.ID, "title": u.Title, "authors": u.Authors, "summary": u.Summary,
		"filename": u.Filename, "sizeBytes": u.SizeBytes, "isKepub": u.IsKepub || u.KepubPath != "",
		"convertToKepub": u.ConvertToKepub, "targetDeviceId": u.TargetDeviceID,
		"progressPercent": u.ProgressPercent, "completed": u.Completed, "hasCover": u.CoverPath != "",
		"createdAt": u.CreatedAt,
	}
}

func (s *Server) koboSendRoutes(r chi.Router) {
	r.Get("/", s.koboSendList)
	r.Post("/upload", s.koboSendUpload)
	r.Get("/{id}/cover", s.koboSendCover)
	r.Delete("/{id}", s.koboSendDelete)
}

func (s *Server) koboSendList(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	uploads, err := s.store.ListKoboUploads(ctx)
	if err != nil {
		s.writeDBError(w, r, err)
		return
	}
	devices, err := s.store.ListKoboDevices(ctx)
	if err != nil {
		s.writeDBError(w, r, err)
		return
	}
	maxBook, quota := s.koboUploadLimits(r)
	out := make([]map[string]any, 0, len(uploads))
	var used int64
	for _, u := range uploads {
		out = append(out, koboUploadDTO(u))
		used += u.SizeBytes
	}
	w.Header().Set("Cache-Control", "private, no-store")
	writeJSON(w, 200, map[string]any{
		"uploads": out, "usedBytes": used, "quotaBytes": quota, "maxBookBytes": maxBook,
		"devices": koboDevicesDTO(devices),
	})
}

func (s *Server) koboSendUpload(w http.ResponseWriter, r *http.Request) {
	if s.kobo == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	ctx := r.Context()
	maxBook, quota := s.koboUploadLimits(r)
	used, err := s.store.UserKoboUploadBytes(ctx)
	if err != nil {
		s.writeDBError(w, r, err)
		return
	}
	if used >= quota {
		writeError(w, 413, "KOBO_QUOTA_EXCEEDED", "Kobo upload quota exceeded.")
		return
	}
	limit := min(maxBook, quota-used)
	r.Body = http.MaxBytesReader(w, r.Body, limit+koboMultipartOverhead)
	multipart, err := r.MultipartReader()
	if err != nil {
		writeError(w, 400, "INVALID_EPUB_UPLOAD", "Expected a multipart EPUB upload.")
		return
	}

	userID := database.UserIDFromContext(ctx)
	parent := filepath.Join(s.kobo.UploadsDir, userID)
	if err := os.MkdirAll(parent, 0o700); err != nil {
		writeError(w, 500, "KOBO_UPLOAD_STORAGE", "Cannot prepare Kobo upload storage.")
		return
	}
	dir, err := os.MkdirTemp(parent, "book-")
	if err != nil {
		writeError(w, 500, "KOBO_UPLOAD_STORAGE", "Cannot prepare Kobo upload storage.")
		return
	}
	published := false
	defer func() {
		if !published {
			_ = os.RemoveAll(dir)
		}
	}()

	u := database.KoboUpload{ID: "upload_" + rand.Text(), ConvertToKepub: true}
	for {
		part, err := multipart.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			koboUploadReadError(w, err)
			return
		}
		if part.FormName() == "file" {
			name := filepath.Base(strings.ReplaceAll(part.FileName(), "\\", "/"))
			if u.FilePath != "" || len(name) > 255 || !strings.HasSuffix(strings.ToLower(name), ".epub") || strings.ContainsAny(name, "\x00\r\n") {
				writeError(w, 400, "INVALID_EPUB_UPLOAD", "Choose one .epub or .kepub.epub file.")
				return
			}
			u.Filename = name
			u.FilePath = filepath.Join(dir, "book.epub")
			f, err := os.OpenFile(u.FilePath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
			if err != nil {
				writeError(w, 500, "KOBO_UPLOAD_STORAGE", "Cannot write Kobo upload.")
				return
			}
			var copyErr error
			u.SizeBytes, copyErr = io.Copy(f, io.LimitReader(part, limit+1))
			closeErr := f.Close()
			if u.SizeBytes > limit {
				if limit < maxBook {
					writeError(w, 413, "KOBO_QUOTA_EXCEEDED", "Kobo upload quota exceeded.")
				} else {
					writeError(w, 413, "KOBO_BOOK_TOO_LARGE", "EPUB exceeds the configured book size limit.")
				}
				return
			}
			if copyErr != nil || closeErr != nil {
				koboUploadReadError(w, errors.Join(copyErr, closeErr))
				return
			}
			continue
		}

		value, err := io.ReadAll(io.LimitReader(part, 257))
		if err != nil {
			koboUploadReadError(w, err)
			return
		}
		if len(value) > 256 {
			writeError(w, 400, "INVALID_EPUB_UPLOAD", "Invalid upload form field.")
			return
		}
		switch part.FormName() {
		case "targetDeviceId":
			u.TargetDeviceID = strings.TrimSpace(string(value))
		case "convertToKepub":
			u.ConvertToKepub, err = strconv.ParseBool(string(value))
			if err != nil {
				writeError(w, 400, "INVALID_EPUB_UPLOAD", "Invalid KePub conversion preference.")
				return
			}
		default:
			writeError(w, 400, "INVALID_EPUB_UPLOAD", "Unknown upload form field.")
			return
		}
	}
	if u.FilePath == "" {
		writeError(w, 400, "INVALID_EPUB_UPLOAD", "EPUB file is required.")
		return
	}
	if u.TargetDeviceID != "" {
		if _, err := s.store.KoboDeviceByID(ctx, u.TargetDeviceID); err != nil {
			s.writeKoboItemError(w, r, err)
			return
		}
	}
	meta, err := kobo.ExtractEPUBMetadata(u.FilePath)
	if err != nil {
		writeError(w, 400, "INVALID_EPUB_UPLOAD", "Cannot read EPUB metadata.")
		return
	}
	u.Title, u.Authors, u.Summary, u.Language = meta.Title, strings.Join(meta.Authors, ", "), meta.Summary, meta.Language
	if strings.TrimSpace(u.Title) == "" {
		u.Title = strings.TrimSuffix(u.Filename, filepath.Ext(u.Filename))
	}
	u.IsKepub = meta.IsAlreadyKepub || strings.HasSuffix(strings.ToLower(u.Filename), ".kepub.epub")
	switch http.DetectContentType(meta.Cover) {
	case "image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp":
		u.CoverPath = filepath.Join(dir, "cover")
		if err := os.WriteFile(u.CoverPath, meta.Cover, 0o600); err != nil {
			writeError(w, 500, "KOBO_UPLOAD_STORAGE", "Cannot save the EPUB cover.")
			return
		}
	}
	if u.ConvertToKepub && !u.IsKepub {
		u.KepubPath = filepath.Join(dir, "book.kepub.epub")
		if err := kobo.ConvertTextEPUBToKepub(u.FilePath, u.KepubPath); err != nil {
			writeError(w, 422, "KOBO_CONVERSION_FAILED", "Cannot convert the EPUB to KePub.")
			return
		}
	}
	u.CreatedAt = time.Now().Unix()
	if err := s.insertKoboUpload(r, u, quota); err != nil {
		if errors.Is(err, errKoboQuota) {
			writeError(w, 413, "KOBO_QUOTA_EXCEEDED", "Kobo upload quota exceeded.")
		} else {
			s.writeKoboItemError(w, r, err)
		}
		return
	}
	published = true
	writeJSON(w, 201, koboUploadDTO(u))
}

func koboUploadReadError(w http.ResponseWriter, err error) {
	var maxErr *http.MaxBytesError
	var pathErr *os.PathError
	switch {
	case errors.As(err, &maxErr):
		writeError(w, 413, "KOBO_UPLOAD_TOO_LARGE", "Kobo upload exceeds the allowed request size.")
	case errors.As(err, &pathErr):
		writeError(w, 500, "KOBO_UPLOAD_STORAGE", "Cannot write Kobo upload.")
	default:
		writeError(w, 400, "INVALID_EPUB_UPLOAD", "Incomplete multipart upload.")
	}
}

func (s *Server) insertKoboUpload(r *http.Request, u database.KoboUpload, quota int64) error {
	ctx := r.Context()
	userID := database.UserIDFromContext(ctx)
	// The aggregate check and insert run in a single SQLite write statement.
	res, err := s.store.DB().ExecContext(ctx, `
INSERT INTO kobo_uploads(id,user_id,target_device_id,filename,title,authors,summary,language,file_path,kepub_path,cover_path,
 size_bytes,is_kepub,convert_to_kepub,created_at,updated_at)
SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?
WHERE (?='' OR EXISTS (SELECT 1 FROM kobo_devices WHERE user_id=? AND id=?))
  AND (SELECT COALESCE(SUM(size_bytes),0) FROM kobo_uploads WHERE user_id=? AND deleted_at=0)<=?`,
		u.ID, userID, u.TargetDeviceID, u.Filename, u.Title, u.Authors, u.Summary, u.Language, u.FilePath,
		u.KepubPath, u.CoverPath, u.SizeBytes, u.IsKepub, u.ConvertToKepub, u.CreatedAt, u.CreatedAt,
		u.TargetDeviceID, userID, u.TargetDeviceID, userID, quota-u.SizeBytes)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil || n > 0 {
		return err
	}
	if u.TargetDeviceID != "" {
		if _, err := s.store.KoboDeviceByID(ctx, u.TargetDeviceID); err != nil {
			return err
		}
	}
	return errKoboQuota
}

func (s *Server) koboSendCover(w http.ResponseWriter, r *http.Request) {
	u, err := s.store.KoboUploadByID(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		s.writeKoboItemError(w, r, err)
		return
	}
	if u.DeletedAt != 0 || u.CoverPath == "" {
		http.NotFound(w, r)
		return
	}
	serveKoboFile(w, r, u.CoverPath, "", "")
}

func (s *Server) koboSendDelete(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	u, err := s.store.KoboUploadByID(ctx, chi.URLParam(r, "id"))
	if err != nil {
		s.writeKoboItemError(w, r, err)
		return
	}
	if u.DeletedAt == 0 {
		if err := s.store.SoftDeleteKoboUpload(ctx, u.ID); err != nil && !errors.Is(err, sql.ErrNoRows) {
			s.writeDBError(w, r, err)
			return
		}
	}
	// Remove individual files so uploads created by earlier versions are also handled.
	var cleanup error
	for _, path := range []string{u.FilePath, u.KepubPath, u.CoverPath} {
		if path != "" {
			if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
				cleanup = err
			}
		}
	}
	if cleanup != nil {
		writeError(w, 500, "KOBO_UPLOAD_STORAGE", "Cannot remove Kobo upload files. Retry deletion to finish cleanup.")
		return
	}
	if dir := filepath.Dir(u.FilePath); strings.HasPrefix(filepath.Base(dir), "book-") {
		_ = os.Remove(dir)
	}
	w.WriteHeader(204)
}
