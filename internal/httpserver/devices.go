package httpserver

import (
	"crypto/rand"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/xJogger/fake-komga-115/internal/database"
)

const deviceCookieName = "fk115_device_id"

func requestDeviceID(r *http.Request) string {
	if header := strings.TrimSpace(r.Header.Get("X-FK115-Device-Id")); header != "" {
		return database.NormalizeDeviceID(header)
	}
	if cookie, err := r.Cookie(deviceCookieName); err == nil {
		return database.NormalizeDeviceID(cookie.Value)
	}
	return ""
}

func (s *Server) listMyDevices(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	principal, _ := s.currentPrincipal(r)
	devices, err := s.store.ListUserDevices(r.Context(), principal.UserID, requestDeviceID(r))
	if err != nil {
		s.writeDBError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, devices)
}

func (s *Server) registerMyDevice(w http.ResponseWriter, r *http.Request) {
	var req struct {
		DeviceID string `json:"deviceId"`
		Label    string `json:"label"`
		IsEink   *bool  `json:"isEink"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	if strings.TrimSpace(req.DeviceID) == "" {
		var random [16]byte
		rand.Read(random[:])
		random[6] = random[6]&0x0f | 0x40
		random[8] = random[8]&0x3f | 0x80
		req.DeviceID = fmt.Sprintf("%x-%x-%x-%x-%x", random[:4], random[4:6], random[6:8], random[8:10], random[10:])
	}
	principal, _ := s.currentPrincipal(r)
	device, err := s.store.RegisterUserDevice(r.Context(), principal.UserID, req.DeviceID, req.Label, r.UserAgent(), req.IsEink)
	if err != nil {
		s.writeDeviceError(w, r, err)
		return
	}
	if principal.Method == "session" && principal.RawSession != "" {
		_ = s.store.BindSessionDeviceID(r.Context(), principal.RawSession, principal.UserID, device.DeviceID)
	}
	s.setDeviceCookie(w, r, device.DeviceID, 31536000)
	w.Header().Set("Cache-Control", "private, no-store")
	writeJSON(w, http.StatusOK, device)
}

func (s *Server) patchMyDevice(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Label  *string `json:"label"`
		IsEink *bool   `json:"isEink"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	principal, _ := s.currentPrincipal(r)
	device, err := s.store.UpdateUserDevice(r.Context(), principal.UserID, chi.URLParam(r, "deviceID"), req.Label, req.IsEink)
	if err != nil {
		s.writeDeviceError(w, r, err)
		return
	}
	device.Current = device.DeviceID == requestDeviceID(r)
	w.Header().Set("Cache-Control", "private, no-store")
	writeJSON(w, http.StatusOK, device)
}

func (s *Server) deleteMyDevice(w http.ResponseWriter, r *http.Request) {
	principal, _ := s.currentPrincipal(r)
	id := chi.URLParam(r, "deviceID")
	if err := s.store.DeleteUserDevice(r.Context(), principal.UserID, id); err != nil {
		s.writeDeviceError(w, r, err)
		return
	}
	if cookie, err := r.Cookie(deviceCookieName); err == nil && database.NormalizeDeviceID(id) == cookie.Value {
		s.setDeviceCookie(w, r, "", -1)
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) listMyClientConnections(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	principal, _ := s.currentPrincipal(r)
	items, err := s.store.ListClientConnectionsForUser(r.Context(), principal.UserID)
	if err != nil {
		s.writeDBError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, items)
}

func (s *Server) patchMyClientConnection(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Label string `json:"label"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	principal, _ := s.currentPrincipal(r)
	item, err := s.store.UpdateClientConnectionLabel(r.Context(), principal.UserID, chi.URLParam(r, "connID"), req.Label)
	if err != nil {
		s.writeDeviceError(w, r, err)
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	writeJSON(w, http.StatusOK, item)
}

func (s *Server) deleteMyClientConnection(w http.ResponseWriter, r *http.Request) {
	principal, _ := s.currentPrincipal(r)
	if err := s.store.DeleteClientConnection(r.Context(), principal.UserID, chi.URLParam(r, "connID")); err != nil {
		s.writeDeviceError(w, r, err)
		return
	}
	s.clearClientConnectionThrottleForUser(principal.UserID)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) setDeviceCookie(w http.ResponseWriter, r *http.Request, id string, maxAge int) {
	http.SetCookie(w, &http.Cookie{
		Name: deviceCookieName, Value: id, Path: "/", MaxAge: maxAge,
		SameSite: http.SameSiteLaxMode, Secure: s.isHTTPSRequest(r),
	})
}

func (s *Server) writeDeviceError(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, database.ErrInvalidDeviceID):
		writeError(w, http.StatusBadRequest, "INVALID_DEVICE_ID", "设备标识须为 4–64 位字母、数字、点、下划线或连字符")
	case errors.Is(err, database.ErrInvalidDeviceLabel):
		writeError(w, http.StatusBadRequest, "INVALID_DEVICE_LABEL", "设备名称最多 120 个字符")
	case errors.Is(err, sql.ErrNoRows):
		writeError(w, http.StatusNotFound, "NOT_FOUND", "设备不存在")
	default:
		s.writeDBError(w, r, err)
	}
}
