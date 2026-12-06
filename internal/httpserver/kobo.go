package httpserver

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/xJogger/fake-komga-115/internal/archive"
	"github.com/xJogger/fake-komga-115/internal/database"
	"github.com/xJogger/fake-komga-115/internal/kobo"
)

type koboDeviceContextKey struct{}

func koboTokenHash(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func (s *Server) koboAuthenticate(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("Referrer-Policy", "no-referrer")
		token := chi.URLParam(r, "token")
		if token == "" || len(token) > 128 {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		ctx := r.Context()
		d, err := s.store.KoboDeviceByTokenHash(ctx, koboTokenHash(token))
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				w.WriteHeader(http.StatusUnauthorized)
			} else {
				s.writeDBError(w, r, err)
			}
			return
		}
		u, err := s.store.UserByID(ctx, d.UserID)
		if errors.Is(err, sql.ErrNoRows) || (err == nil && !u.Enabled) {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if err != nil {
			s.writeDBError(w, r, err)
			return
		}
		ctx = database.WithUserScope(ctx, u.Scope())
		hint := strings.TrimSpace(r.Header.Get("x-kobo-devicemodel"))
		if hint != "" && len(hint) <= 128 && utf8.ValidString(hint) {
			select {
			case s.koboHints <- struct{}{}:
				go func() {
					defer func() { <-s.koboHints }()
					hintCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
					defer cancel()
					_ = s.store.RecordKoboDetectedModel(hintCtx, d.ID, hint)
				}()
			default:
				// Keep hints advisory under concurrent device traffic.
			}
		}
		if s.kobo == nil {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(ctx, koboDeviceContextKey{}, d)))
	})
}

func koboDevice(r *http.Request) database.KoboDevice {
	return r.Context().Value(koboDeviceContextKey{}).(database.KoboDevice)
}

func (s *Server) koboRoutes(r chi.Router) {
	r.Use(s.koboAuthenticate)
	r.Get("/v1/initialization", s.koboInitialization)
	r.Get("/v1/library/sync", s.koboSync)
	r.Get("/v1/library/{itemID}/metadata", s.koboMetadata)
	r.Get("/v1/library/{itemID}/state", s.koboGetState)
	r.Put("/v1/library/{itemID}/state", s.koboPutState)
	r.Patch("/v1/library/{itemID}/state", s.koboPutState)
	r.Get("/v1/books/{itemID}/download", s.koboDownload)
	r.Head("/v1/books/{itemID}/download", s.koboDownload)
	r.Get("/v1/books/{itemID}/thumbnail", s.koboThumbnail)
	r.Get("/v1/books/{itemID}/thumbnail/{width}/{height}/*", s.koboThumbnail)
	r.Get("/v1/books/{itemID}/thumbnail/{width}/{height}", s.koboThumbnail)
	r.Post("/v1/auth/device", s.koboOfflineAuth)
	r.Post("/v1/auth/refresh", s.koboOfflineAuth)
	r.Get("/v1/user/profile", s.koboOfflineProfile)
	r.Get("/v1/user/loyalty/benefits", s.koboOfflineEmptyList)
	r.Get("/v1/deals", s.koboOfflineEmptyList)
	r.Get("/v1/analytics/gettests", s.koboOfflineTests)
	r.Post("/v1/analytics/gettests", s.koboOfflineTests)
	r.Post("/v1/analytics/event", s.koboOfflineEvent)
	r.NotFound(func(w http.ResponseWriter, r *http.Request) { http.NotFound(w, r) })
}

func parseKoboURL(value string) (*url.URL, bool) {
	u, err := url.Parse(value)
	return u, err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Hostname() != "" &&
		u.User == nil && !u.ForceQuery && u.RawQuery == "" && u.Fragment == "" &&
		!strings.ContainsAny(value, " \t\r\n\\#")
}

func (s *Server) koboBaseURL(r *http.Request) string {
	if value, _ := s.store.GetSetting(r.Context(), "kobo_base_url"); value != "" {
		return strings.TrimRight(value, "/")
	}
	proto := "http"
	if s.isHTTPSRequest(r) {
		proto = "https"
	}
	return (&url.URL{Scheme: proto, Host: r.Host}).String()
}

func (s *Server) koboEndpoint(r *http.Request) string {
	return s.koboBaseURL(r) + "/kobo/" + url.PathEscape(chi.URLParam(r, "token"))
}

func (s *Server) koboInitialization(w http.ResponseWriter, r *http.Request) {
	base := s.koboEndpoint(r)
	w.Header().Set("x-kobo-apitoken", "e30=")
	image := base + "/v1/books/{ImageId}/thumbnail"
	resources := map[string]string{
		"image_host": base, "image_url_template": image + "/{Width}/{Height}/{IsGreyscale}/image.jpg",
		"image_url_quality_template": image + "/{Width}/{Height}/{Quality}/{IsGreyscale}/image.jpg",
		"library_sync":               base + "/v1/library/sync", "library_items": base + "/v1/library/{Ids}/metadata",
		"reading_state": base + "/v1/library/{Ids}/state", "book_download": base + "/v1/books/{RevisionId}/download",
	}
	if s.store.BoolSetting(r.Context(), "kobo_offline_compat_enabled", false) {
		resources["device_auth"] = base + "/v1/auth/device"
		resources["device_auth_refresh"] = base + "/v1/auth/refresh"
		resources["user_profile"] = base + "/v1/user/profile"
		resources["loyalty_benefits"] = base + "/v1/user/loyalty/benefits"
		resources["deals"] = base + "/v1/deals"
		resources["get_tests"] = base + "/v1/analytics/gettests"
		resources["analytics_event"] = base + "/v1/analytics/event"
	}
	writeJSON(w, 200, map[string]any{"Resources": resources})
}

type koboItem struct {
	book   database.Book
	upload kobo.UploadedBook
}

func (i koboItem) id() string {
	if i.upload.ID != "" {
		return "upload:" + i.upload.ID
	}
	return "comic:" + i.book.ID
}

func (i koboItem) modified() time.Time {
	if i.upload.ID != "" {
		// Reading progress does not change the uploaded publication.
		return time.Unix(i.upload.CreatedAt, 0).UTC()
	}
	return i.book.UpdatedAt.UTC()
}

func (i koboItem) metadata(base string) map[string]any {
	title := database.StripArchiveExt(i.book.Name)
	var authors []string
	var description, language string
	size, format := i.book.Size, "KEPUB"
	if u := i.upload; u.ID != "" {
		title, description, language, size = u.Title, u.Summary, u.Language, u.DownloadSize()
		if u.Authors != "" {
			authors = strings.Split(u.Authors, ", ")
		}
		if !u.IsKepub && u.KepubPath == "" {
			format = "EPUB3"
		}
	} else if archive.IsEPUB(i.book.Name) {
		if archive.IsKEPUBFileName(i.book.Name) {
			format = "KEPUB"
		} else {
			format = "EPUB3"
		}
	}
	if authors == nil {
		authors = []string{}
	}
	roles := make([]map[string]string, 0, len(authors))
	for _, author := range authors {
		roles = append(roles, map[string]string{"Name": author})
	}
	if language == "" {
		language = "en"
	}
	id := i.id()
	return map[string]any{
		"RevisionId": id, "EntitlementId": id, "CrossRevisionId": id, "Title": title,
		"WorkId": id, "Contributors": authors, "ContributorRoles": roles, "Description": description, "Language": language,
		"CoverImageId": id, "CoverImageUrl": base + "/v1/books/" + url.PathEscape(id) + "/thumbnail",
		"DownloadUrls": []any{map[string]any{"Url": base + "/v1/books/" + url.PathEscape(id) + "/download",
			"Format": format, "Size": size, "DrmType": "None", "Platform": "Generic"}},
		"IsSocialEnabled": false, "IsInternetArchive": false, "PublicationDate": i.modified(),
	}
}

func (s *Server) koboLookup(r *http.Request) (koboItem, error) {
	id, err := url.PathUnescape(chi.URLParam(r, "itemID"))
	if err != nil {
		return koboItem{}, sql.ErrNoRows
	}
	ctx := r.Context()
	if uploadID, ok := strings.CutPrefix(id, "upload:"); ok {
		u, err := s.store.KoboUploadByID(ctx, uploadID)
		if err == nil && (u.DeletedAt != 0 || (u.TargetDeviceID != "" && u.TargetDeviceID != koboDevice(r).ID)) {
			err = sql.ErrNoRows
		}
		return koboItem{upload: s.kobo.UploadedBook(u)}, err
	}
	b, err := s.store.BookByID(ctx, strings.TrimPrefix(id, "comic:"))
	if scope, _ := database.UserScopeFromContext(ctx); err == nil && !scope.DisplaysLibrary(b.LibraryID) {
		err = sql.ErrNoRows
	}
	return koboItem{book: b}, err
}

func (s *Server) koboMetadata(w http.ResponseWriter, r *http.Request) {
	i, err := s.koboLookup(r)
	if err != nil {
		s.writeKoboItemError(w, r, err)
		return
	}
	writeJSON(w, 200, []any{i.metadata(s.koboEndpoint(r))})
}

func koboHashRevision(parts ...string) string {
	encoded, _ := json.Marshal(parts)
	sum := sha256.Sum256(encoded)
	return hex.EncodeToString(sum[:])
}

func koboComicCacheKey(book database.Book, device database.KoboDevice) kobo.CacheKey {
	revision := koboHashRevision(archive.BookVersion(book), database.StripArchiveExt(book.Name))
	if kobo.ComicSplitsSpreads(device) {
		revision = koboHashRevision(revision, "comic-page-map-v1")
	}
	return kobo.CacheKey{BookID: book.ID, ProfileHash: kobo.ProfileHash(device), Revision: revision}
}

func (s *Server) koboDownload(w http.ResponseWriter, r *http.Request) {
	i, err := s.koboLookup(r)
	if err != nil {
		s.writeKoboItemError(w, r, err)
		return
	}
	if u := i.upload; u.ID != "" {
		name := u.Filename
		if (u.IsKepub || u.KepubPath != "") && !strings.HasSuffix(strings.ToLower(name), ".kepub.epub") {
			name = strings.TrimSuffix(name, filepath.Ext(name)) + ".kepub.epub"
		}
		s.serveKoboUpload(w, r, u.UserID, u.DownloadPath(), name, "application/epub+zip")
		return
	}
	book := i.book
	if archive.IsEPUB(book.Name) {
		reader, _, modTime, closer, err := s.archive.OpenBookStream(database.WithOptionalCacheWrites(r.Context(), s.logger), book)
		if err != nil {
			if writeThumbnailCanceled(w, r, err) {
				return
			}
			if errors.Is(err, sql.ErrNoRows) || errors.Is(err, os.ErrNotExist) {
				http.NotFound(w, r)
			} else {
				writeError(w, http.StatusServiceUnavailable, "KOBO_DOWNLOAD_FAILED", "EPUB file stream is unavailable.")
			}
			return
		}
		defer closer.Close()
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("Content-Type", "application/epub+zip")
		w.Header().Set("Content-Disposition", formatAttachmentDisposition(book.Name))
		http.ServeContent(w, r, book.Name, modTime, reader)
		return
	}
	downloadName := database.StripArchiveExt(book.Name) + ".kepub.epub"
	if r.Method == http.MethodHead {
		if s.kobo != nil && s.kobo.Cache != nil {
			if file, ok := s.kobo.Cache.Get(koboComicCacheKey(book, koboDevice(r))); ok {
				serveKoboFile(w, r, file, downloadName, "application/epub+zip")
				return
			}
		}
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("Content-Type", "application/epub+zip")
		w.Header().Set("Content-Disposition", formatAttachmentDisposition(downloadName))
		w.WriteHeader(http.StatusOK)
		return
	}
	file, err := s.kobo.EnsureComic(database.WithOptionalCacheWrites(r.Context(), s.logger), koboDevice(r).ID, book.ID)
	if err != nil {
		if writeThumbnailCanceled(w, r, err) {
			return
		}
		if errors.Is(err, sql.ErrNoRows) {
			http.NotFound(w, r)
		} else {
			writeError(w, http.StatusServiceUnavailable, "KOBO_CONVERSION_FAILED", "Comic conversion is unavailable.")
		}
		return
	}
	serveKoboFile(w, r, file, downloadName, "application/epub+zip")
}

func serveKoboFile(w http.ResponseWriter, r *http.Request, path, name, mediaType string) {
	f, err := os.Open(path)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	serveKoboContent(w, r, f, name, mediaType)
}

func (s *Server) serveKoboUpload(w http.ResponseWriter, r *http.Request, userID, stored, name, mediaType string) {
	if s.kobo == nil {
		http.NotFound(w, r)
		return
	}
	f, err := s.kobo.OpenUpload(userID, stored)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	serveKoboContent(w, r, f, name, mediaType)
}

func serveKoboContent(w http.ResponseWriter, r *http.Request, f *os.File, name, mediaType string) {
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	if mediaType != "" {
		w.Header().Set("Content-Type", mediaType)
	}
	if name != "" {
		w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": name}))
	}
	http.ServeContent(w, r, name, info.ModTime(), f)
}

func (s *Server) koboThumbnail(w http.ResponseWriter, r *http.Request) {
	i, err := s.koboLookup(r)
	if err != nil {
		s.writeKoboItemError(w, r, err)
		return
	}
	if i.upload.CoverPath != "" {
		s.serveKoboUpload(w, r, i.upload.UserID, i.upload.CoverPath, "", "")
		return
	}
	if i.book.ID != "" && s.thumbs != nil {
		cover, ok, err := s.thumbs.GetBookCover(r.Context(), i.book.ID)
		if writeThumbnailCanceled(w, r, err) {
			return
		}
		if err == nil && ok {
			writeBookCover(w, cover)
			return
		}
		cover, ok, err = s.thumbs.Get(r.Context(), i.book.SeriesID)
		if writeThumbnailCanceled(w, r, err) {
			return
		}
		if err == nil && ok {
			writeBookCover(w, cover)
			return
		}
	}
	if writeThumbnailCanceled(w, r, nil) {
		return
	}
	s.writeUncachedPlaceholder(w)
}

func (s *Server) koboOfflineEnabled(w http.ResponseWriter, r *http.Request) bool {
	on := s.store.BoolSetting(r.Context(), "kobo_offline_compat_enabled", false)
	if !on {
		http.NotFound(w, r)
	}
	return on
}

func (s *Server) koboOfflineAuth(w http.ResponseWriter, r *http.Request) {
	if s.koboOfflineEnabled(w, r) {
		writeJSON(w, 200, map[string]any{
			"AccessToken": "offline", "RefreshToken": "offline", "TokenType": "Bearer",
			"UserKey": koboDevice(r).ID, "TrackingId": koboDevice(r).ID,
		})
	}
}

func (s *Server) koboOfflineProfile(w http.ResponseWriter, r *http.Request) {
	if s.koboOfflineEnabled(w, r) {
		writeJSON(w, 200, map[string]any{"UserKey": koboDevice(r).ID, "IsAnonymous": false})
	}
}

func (s *Server) koboOfflineEmptyList(w http.ResponseWriter, r *http.Request) {
	if s.koboOfflineEnabled(w, r) {
		writeJSON(w, 200, []any{})
	}
}

func (s *Server) koboOfflineTests(w http.ResponseWriter, r *http.Request) {
	if s.koboOfflineEnabled(w, r) {
		writeJSON(w, 200, map[string]any{"Result": "Success", "TestKey": "", "Tests": []any{}})
	}
}

func (s *Server) koboOfflineEvent(w http.ResponseWriter, r *http.Request) {
	if s.koboOfflineEnabled(w, r) {
		w.WriteHeader(http.StatusNoContent)
	}
}

func decodeKoboCursor(value string) (string, bool) {
	if len(value) > 2048 {
		return "", false
	}
	for _, encoding := range []*base64.Encoding{base64.StdEncoding, base64.RawStdEncoding, base64.RawURLEncoding, base64.URLEncoding} {
		raw, err := encoding.DecodeString(value)
		if err == nil && json.Valid(raw) && len(raw) > 0 && raw[0] == '{' {
			return string(raw), true
		}
	}
	return "", false
}
