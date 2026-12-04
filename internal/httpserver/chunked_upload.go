package httpserver

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/xJogger/fake-komga-115/internal/database"
	"github.com/xJogger/fake-komga-115/internal/extmeta"
)

type chunkUploadKind string

const (
	minChunkUploadBytes             int64 = 1 << 20
	defaultChunkUploadBytes         int64 = 20 << 20
	maxChunkUploadBytes             int64 = 64 << 20
	chunkUploadSessionTTL                 = 6 * time.Hour
	defaultChunkSweepInterval             = 30 * time.Minute
	chunkUploadSessionPrefix              = ".fk115-upload-session-"
	chunkUploadPayloadFilename            = "payload.part"
	maxMetadataChunkSessions              = 16
	maxMetadataChunkSessionsPerUser       = 4
	maxKoboChunkSessions                  = 48
	maxKoboChunkSessionsPerUser           = 6

	chunkUploadKindMetadata chunkUploadKind = "metadata"
	chunkUploadKindKobo     chunkUploadKind = "kobo"
)

var errChunkSessionLimit = errors.New("too many active chunked upload sessions")

func chunkSessionLimits(kind chunkUploadKind) (poolLimit, userLimit int) {
	switch kind {
	case chunkUploadKindMetadata:
		return maxMetadataChunkSessions, maxMetadataChunkSessionsPerUser
	case chunkUploadKindKobo:
		return maxKoboChunkSessions, maxKoboChunkSessionsPerUser
	default:
		return maxKoboChunkSessions, maxKoboChunkSessionsPerUser
	}
}

type chunkUploadSession struct {
	mu             sync.Mutex
	id             string
	kind           chunkUploadKind
	userID         string
	filename       string
	totalBytes     int64
	chunkBytes     int64
	receivedBytes  int64
	updatedAt      time.Time
	dir            string
	partPath       string
	closed         bool
	convertToKepub bool
	targetDeviceID string
}

type chunkUploadStore struct {
	mu             sync.Mutex
	sessions       map[string]*chunkUploadSession
	nowFunc        func() time.Time
	sweepInterval  time.Duration
	janitorRunning bool
}

func newChunkUploadStore() *chunkUploadStore {
	return &chunkUploadStore{
		sessions:      make(map[string]*chunkUploadSession),
		nowFunc:       time.Now,
		sweepInterval: defaultChunkSweepInterval,
	}
}

func (s *Server) chunkUploadStore() *chunkUploadStore {
	s.chunkUploadsOnce.Do(func() {
		if s.chunkUploads == nil {
			s.chunkUploads = newChunkUploadStore()
		}
	})
	return s.chunkUploads
}

func (m *chunkUploadStore) now() time.Time {
	if m != nil && m.nowFunc != nil {
		return m.nowFunc()
	}
	return time.Now()
}

func normalizeChunkUploadBytes(requested int64) int64 {
	if requested <= 0 {
		return defaultChunkUploadBytes
	}
	if requested < minChunkUploadBytes {
		return minChunkUploadBytes
	}
	if requested > maxChunkUploadBytes {
		return maxChunkUploadBytes
	}
	return requested
}

func newChunkUploadID() (string, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(raw[:]), nil
}

func isValidChunkUploadID(id string) bool {
	if len(id) != 32 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func (m *chunkUploadStore) sweepExpiredLocked(now time.Time) []string {
	var removeDirs []string
	for id, sess := range m.sessions {
		if !sess.mu.TryLock() {
			continue
		}
		expired := !sess.closed && now.Sub(sess.updatedAt) > chunkUploadSessionTTL
		if expired {
			sess.closed = true
		}
		sess.mu.Unlock()
		if expired {
			delete(m.sessions, id)
			if sess.dir != "" {
				removeDirs = append(removeDirs, sess.dir)
			}
		}
	}
	return removeDirs
}

func (m *chunkUploadStore) runJanitor() {
	for {
		m.mu.Lock()
		interval := m.sweepInterval
		if interval <= 0 {
			interval = defaultChunkSweepInterval
		}
		m.mu.Unlock()

		timer := time.NewTimer(interval)
		<-timer.C

		now := m.now()
		m.mu.Lock()
		removeDirs := m.sweepExpiredLocked(now)
		shouldExit := len(m.sessions) == 0
		if shouldExit {
			m.janitorRunning = false
		}
		m.mu.Unlock()

		for _, dir := range removeDirs {
			_ = os.RemoveAll(dir)
		}

		if shouldExit {
			return
		}
	}
}

func (m *chunkUploadStore) withinSessionLimitsLocked(kind chunkUploadKind, userID string) bool {
	poolLimit, userLimit := chunkSessionLimits(kind)
	var kindCount, userCount int
	for _, sess := range m.sessions {
		if sess.kind != kind {
			continue
		}
		kindCount++
		if sess.userID == userID {
			userCount++
		}
	}
	return kindCount < poolLimit && userCount < userLimit
}

func (m *chunkUploadStore) pendingBytesForUser(kind chunkUploadKind, userID string, now time.Time) int64 {
	if m == nil || userID == "" {
		return 0
	}
	if now.IsZero() {
		now = m.now()
	}
	m.sweepExpiredAt("", now)

	m.mu.Lock()
	candidates := make([]*chunkUploadSession, 0)
	for _, sess := range m.sessions {
		if sess.kind == kind && sess.userID == userID {
			candidates = append(candidates, sess)
		}
	}
	m.mu.Unlock()

	var total int64
	for _, sess := range candidates {
		if !sess.mu.TryLock() {
			// Session is actively handling a part/complete request; include it conservatively.
			total += sess.totalBytes
			continue
		}
		active := !sess.closed && now.Sub(sess.updatedAt) <= chunkUploadSessionTTL
		sess.mu.Unlock()
		if active {
			total += sess.totalBytes
		}
	}
	return total
}

func (m *chunkUploadStore) sweepExpired(baseDir string) {
	m.sweepExpiredAt(baseDir, m.now())
}

func (m *chunkUploadStore) sweepExpiredAt(baseDir string, now time.Time) {
	m.mu.Lock()
	removeDirs := m.sweepExpiredLocked(now)
	var activeDirs map[string]struct{}
	if baseDir != "" {
		activeDirs = make(map[string]struct{}, len(m.sessions))
		for _, sess := range m.sessions {
			activeDirs[filepath.Base(sess.dir)] = struct{}{}
		}
	}
	m.mu.Unlock()

	for _, dir := range removeDirs {
		_ = os.RemoveAll(dir)
	}

	if baseDir == "" {
		return
	}
	entries, err := os.ReadDir(baseDir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		if !entry.Type().IsDir() || !strings.HasPrefix(name, chunkUploadSessionPrefix) {
			continue
		}
		if _, active := activeDirs[name]; active {
			continue
		}
		dirPath := filepath.Join(baseDir, name)
		info, err := os.Lstat(dirPath)
		if err != nil || !info.IsDir() {
			continue
		}
		lastMod := info.ModTime()
		if partInfo, err := os.Lstat(filepath.Join(dirPath, chunkUploadPayloadFilename)); err == nil && partInfo.ModTime().After(lastMod) {
			lastMod = partInfo.ModTime()
		}
		if now.Sub(lastMod) > chunkUploadSessionTTL {
			_ = os.RemoveAll(dirPath)
		}
	}
}

func cleanupChunkSessionDirs(baseDir string) error {
	if baseDir == "" {
		return nil
	}
	info, err := os.Lstat(baseDir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return nil
	}
	entries, err := os.ReadDir(baseDir)
	if err != nil {
		return err
	}
	var cleanupErr error
	for _, entry := range entries {
		if !entry.Type().IsDir() || !strings.HasPrefix(entry.Name(), chunkUploadSessionPrefix) {
			continue
		}
		if err := os.RemoveAll(filepath.Join(baseDir, entry.Name())); err != nil && !errors.Is(err, os.ErrNotExist) {
			cleanupErr = errors.Join(cleanupErr, err)
		}
	}
	return cleanupErr
}

func (m *chunkUploadStore) create(baseDir string, sess *chunkUploadSession) error {
	m.sweepExpired(baseDir)

	m.mu.Lock()
	allowed := m.withinSessionLimitsLocked(sess.kind, sess.userID)
	m.mu.Unlock()
	if !allowed {
		return errChunkSessionLimit
	}

	uploadID, err := newChunkUploadID()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(baseDir, 0o700); err != nil {
		return err
	}
	sessionDir := filepath.Join(baseDir, chunkUploadSessionPrefix+uploadID)
	if filepath.Dir(sessionDir) != filepath.Clean(baseDir) {
		return errors.New("invalid upload session path")
	}
	if err := os.Mkdir(sessionDir, 0o700); err != nil {
		return err
	}
	partPath := filepath.Join(sessionDir, chunkUploadPayloadFilename)
	f, err := os.OpenFile(partPath, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
	if err != nil {
		_ = os.RemoveAll(sessionDir)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.RemoveAll(sessionDir)
		return err
	}

	sess.id = uploadID
	sess.dir = sessionDir
	sess.partPath = partPath
	sess.receivedBytes = 0
	sess.updatedAt = m.now()

	m.mu.Lock()
	if !m.withinSessionLimitsLocked(sess.kind, sess.userID) {
		m.mu.Unlock()
		_ = os.RemoveAll(sessionDir)
		return errChunkSessionLimit
	}
	m.sessions[uploadID] = sess
	startJanitor := !m.janitorRunning
	if startJanitor {
		m.janitorRunning = true
	}
	m.mu.Unlock()
	if startJanitor {
		go m.runJanitor()
	}
	return nil
}

func (m *chunkUploadStore) lookup(kind chunkUploadKind, uploadID string) *chunkUploadSession {
	if !isValidChunkUploadID(uploadID) {
		return nil
	}
	m.mu.Lock()
	sess := m.sessions[uploadID]
	m.mu.Unlock()
	if sess == nil || sess.kind != kind {
		return nil
	}
	return sess
}

func (m *chunkUploadStore) removeFromMap(sess *chunkUploadSession) {
	m.mu.Lock()
	if m.sessions[sess.id] == sess {
		delete(m.sessions, sess.id)
	}
	m.mu.Unlock()
}

func (m *chunkUploadStore) discardSession(sess *chunkUploadSession) {
	m.removeFromMap(sess)
	if sess.dir != "" {
		_ = os.RemoveAll(sess.dir)
	}
}

func (m *chunkUploadStore) consumeForComplete(w http.ResponseWriter, r *http.Request, kind chunkUploadKind, uploadID string) (*chunkUploadSession, bool) {
	userID := database.UserIDFromContext(r.Context())
	sess := m.lookup(kind, uploadID)
	if sess == nil || sess.userID != userID {
		writeError(w, http.StatusNotFound, "NOT_FOUND", "Upload session not found.")
		return nil, false
	}

	sess.mu.Lock()
	if sess.closed {
		sess.mu.Unlock()
		writeError(w, http.StatusNotFound, "NOT_FOUND", "Upload session not found.")
		return nil, false
	}
	if m.now().Sub(sess.updatedAt) > chunkUploadSessionTTL {
		sess.closed = true
		sess.mu.Unlock()
		m.discardSession(sess)
		writeError(w, http.StatusNotFound, "NOT_FOUND", "Upload session not found.")
		return nil, false
	}
	if sess.receivedBytes != sess.totalBytes {
		sess.mu.Unlock()
		writeError(w, http.StatusConflict, "UPLOAD_INCOMPLETE", "Upload is incomplete; not all parts have been received.")
		return nil, false
	}
	sess.closed = true
	sess.mu.Unlock()

	m.removeFromMap(sess)
	info, err := os.Stat(sess.partPath)
	if err != nil || !info.Mode().IsRegular() || info.Size() != sess.totalBytes {
		_ = os.RemoveAll(sess.dir)
		writeError(w, http.StatusConflict, "UPLOAD_INCOMPLETE", "Uploaded file size does not match declared totalBytes.")
		return nil, false
	}
	return sess, true
}

func (s *Server) handleChunkUploadPart(
	w http.ResponseWriter,
	r *http.Request,
	kind chunkUploadKind,
	onTooLarge func(http.ResponseWriter, int64),
) {
	uploadID := chi.URLParam(r, "uploadID")
	partIndex, err := strconv.ParseInt(chi.URLParam(r, "partIndex"), 10, 64)
	if err != nil || partIndex < 0 {
		writeError(w, http.StatusBadRequest, "INVALID_REQUEST", "Invalid part index.")
		return
	}

	store := s.chunkUploadStore()
	userID := database.UserIDFromContext(r.Context())
	sess := store.lookup(kind, uploadID)
	if sess == nil || sess.userID != userID {
		writeError(w, http.StatusNotFound, "NOT_FOUND", "Upload session not found.")
		return
	}

	sess.mu.Lock()
	if sess.closed {
		sess.mu.Unlock()
		writeError(w, http.StatusNotFound, "NOT_FOUND", "Upload session not found.")
		return
	}
	if store.now().Sub(sess.updatedAt) > chunkUploadSessionTTL {
		sess.closed = true
		sess.mu.Unlock()
		store.discardSession(sess)
		writeError(w, http.StatusNotFound, "NOT_FOUND", "Upload session not found.")
		return
	}

	totalParts := (sess.totalBytes + sess.chunkBytes - 1) / sess.chunkBytes
	if partIndex >= totalParts {
		sess.mu.Unlock()
		writeError(w, http.StatusBadRequest, "INVALID_REQUEST", "Part index out of range.")
		return
	}
	expectedOffset := partIndex * sess.chunkBytes
	if expectedOffset > sess.receivedBytes {
		sess.mu.Unlock()
		writeError(w, http.StatusConflict, "UPLOAD_OFFSET_MISMATCH", "Upload part received out of order.")
		return
	}

	expectedLen := min(sess.chunkBytes, sess.totalBytes-expectedOffset)
	if r.ContentLength > sess.chunkBytes {
		sess.mu.Unlock()
		onTooLarge(w, sess.chunkBytes)
		return
	}
	body := http.MaxBytesReader(w, r.Body, sess.chunkBytes)
	r.Body = body

	f, err := os.OpenFile(sess.partPath, os.O_RDWR, 0o600)
	if err != nil {
		sess.mu.Unlock()
		writeError(w, http.StatusInternalServerError, "UPLOAD_STORAGE_ERROR", "Cannot open upload staging file.")
		return
	}
	if err := f.Truncate(expectedOffset); err != nil {
		_ = f.Close()
		sess.mu.Unlock()
		writeError(w, http.StatusInternalServerError, "UPLOAD_STORAGE_ERROR", "Cannot prepare upload staging file.")
		return
	}
	if _, err := f.Seek(expectedOffset, io.SeekStart); err != nil {
		_ = f.Close()
		sess.mu.Unlock()
		writeError(w, http.StatusInternalServerError, "UPLOAD_STORAGE_ERROR", "Cannot seek upload staging file.")
		return
	}
	sess.receivedBytes = expectedOffset

	written, copyErr := io.CopyN(f, body, expectedLen)
	if errors.Is(copyErr, io.EOF) {
		copyErr = nil
	}
	var extra int64
	var extraErr error
	if copyErr == nil && written == expectedLen {
		extra, extraErr = io.Copy(io.Discard, body)
	}
	closeErr := f.Close()

	if copyErr != nil || extraErr != nil || closeErr != nil || extra > 0 || written != expectedLen {
		_ = os.Truncate(sess.partPath, expectedOffset)
		sess.receivedBytes = expectedOffset
		sess.mu.Unlock()

		var maxBytesErr *http.MaxBytesError
		var pathErr *os.PathError
		switch {
		case errors.As(copyErr, &maxBytesErr) || errors.As(extraErr, &maxBytesErr):
			onTooLarge(w, sess.chunkBytes)
		case errors.Is(copyErr, context.Canceled) || errors.Is(extraErr, context.Canceled) || errors.Is(r.Context().Err(), context.Canceled):
			writeError(w, 499, "REQUEST_CANCELED", "Request canceled.")
		case closeErr != nil || errors.As(copyErr, &pathErr):
			writeError(w, http.StatusInternalServerError, "UPLOAD_STORAGE_ERROR", "Failed to write uploaded chunk.")
		case copyErr != nil || extraErr != nil:
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST", "Failed to read uploaded chunk.")
		default:
			writeError(w, http.StatusBadRequest, "INVALID_CHUNK_SIZE", "Uploaded part length does not match expected chunk size.")
		}
		return
	}

	newSize := expectedOffset + written
	sess.receivedBytes = newSize
	sess.updatedAt = store.now()
	sess.mu.Unlock()

	writeJSON(w, http.StatusOK, map[string]any{
		"uploadId":      uploadID,
		"partIndex":     partIndex,
		"receivedBytes": newSize,
	})
}

func (s *Server) handleChunkUploadAbort(w http.ResponseWriter, r *http.Request, kind chunkUploadKind) {
	uploadID := chi.URLParam(r, "uploadID")
	store := s.chunkUploadStore()
	if !isValidChunkUploadID(uploadID) {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	sess := store.lookup(kind, uploadID)
	if sess == nil {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	userID := database.UserIDFromContext(r.Context())
	if sess.userID != userID {
		writeError(w, http.StatusNotFound, "NOT_FOUND", "Upload session not found.")
		return
	}

	sess.mu.Lock()
	if sess.closed {
		sess.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
		return
	}
	sess.closed = true
	sess.mu.Unlock()

	store.discardSession(sess)
	w.WriteHeader(http.StatusNoContent)
}

type flexibleUploadBool struct {
	set   bool
	value bool
}

func (b *flexibleUploadBool) UnmarshalJSON(data []byte) error {
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "null" {
		b.set = false
		return nil
	}
	var v bool
	if err := json.Unmarshal(data, &v); err == nil {
		b.set = true
		b.value = v
		return nil
	}
	var s string
	if err := json.Unmarshal(data, &s); err == nil {
		parsed, valid := parseUploadBool(s)
		if !valid {
			return extmeta.ErrInvalidConfig
		}
		b.set = true
		b.value = parsed
		return nil
	}
	return extmeta.ErrInvalidConfig
}

func decodeOptionalJSON(w http.ResponseWriter, r *http.Request, target any) error {
	if r.Body == nil {
		return nil
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
	if err != nil {
		return err
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return nil
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(target); err != nil {
		return err
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return errors.New("unexpected trailing JSON content")
	}
	return nil
}

func moveStagedFile(src, dst string) error {
	if err := os.Rename(src, dst); err == nil {
		return nil
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		_ = os.Remove(dst)
		return err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(dst)
		return err
	}
	_ = in.Close()
	_ = os.Remove(src)
	return nil
}
