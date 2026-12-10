package httpserver

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/xJogger/fake-komga-115/internal/diagnostics"
)

const maxEinkProbeBodyBytes = 64 << 10 // 64 KiB

func (s *Server) postEinkProbe(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxEinkProbeBodyBytes)
	var req struct {
		DeviceID string `json:"deviceId"`
		Label    string `json:"label"`
		Report   string `json:"report"`
	}
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeError(w, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "E-Ink probe payload exceeds 64 KiB limit.")
			return
		}
		writeError(w, http.StatusBadRequest, "INVALID_REQUEST", "Invalid E-Ink probe payload.")
		return
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeError(w, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "E-Ink probe payload exceeds 64 KiB limit.")
			return
		}
		writeError(w, http.StatusBadRequest, "INVALID_REQUEST", "Invalid trailing data in E-Ink probe payload.")
		return
	}
	deviceID := strings.TrimSpace(req.DeviceID)
	report := strings.TrimSpace(req.Report)
	if deviceID == "" {
		writeError(w, http.StatusBadRequest, "INVALID_REQUEST", "deviceId is required.")
		return
	}
	if report == "" {
		writeError(w, http.StatusBadRequest, "INVALID_REQUEST", "report is required.")
		return
	}
	rec := s.diagnosticsRecorder()
	if rec == nil {
		writeError(w, http.StatusServiceUnavailable, "DIAGNOSTICS_UNAVAILABLE", "Diagnostics recorder is not available.")
		return
	}
	if err := rec.SaveEinkProbe(deviceID, req.Label, req.Report); err != nil {
		if errors.Is(err, diagnostics.ErrInvalidEinkProbe) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, "EINK_PROBE_SAVE_FAILED", "Failed to persist E-Ink hardware probe.")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}
