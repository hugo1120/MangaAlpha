package diagnostics

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	einkProbeFileName    = "eink-probe.txt"
	MaxEinkProbeBytes    = 192 << 10 // 192 KiB total cap on eink-probe.txt (3 devices * 56 KiB + JSON overhead)
	maxEinkProbeDevices  = 3
	maxEinkProbePerEntry = 56 << 10 // 56 KiB per device, aligned with client probe cap & 64 KiB HTTP limit
)

// ErrInvalidEinkProbe indicates missing or invalid fields in an E-Ink hardware probe submission.
var ErrInvalidEinkProbe = errors.New("invalid e-ink probe")

type einkProbeRecord struct {
	DeviceID  string `json:"deviceId"`
	Label     string `json:"label,omitempty"`
	UpdatedAt string `json:"updatedAt"`
	Report    string `json:"report"`
}

// SanitizeMultilineText sanitizes free-form multi-line diagnostic text line by line
// via SanitizeText, preserves newline boundaries, and truncates safely on a UTF-8
// boundary to at most maxBytes bytes.
func SanitizeMultilineText(raw string, maxBytes int) string {
	if maxBytes <= 0 || strings.TrimSpace(raw) == "" {
		return ""
	}
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")
	rawLines := strings.Split(normalized, "\n")
	sanitized := make([]string, 0, len(rawLines))
	for _, line := range rawLines {
		sanitized = append(sanitized, SanitizeText(line))
	}
	joined := strings.Trim(strings.Join(sanitized, "\n"), "\n")
	if joined == "" {
		return ""
	}
	return truncateUTF8Bytes(joined, maxBytes)
}

func truncateUTF8Bytes(s string, maxBytes int) string {
	if maxBytes <= 0 {
		return ""
	}
	if len(s) <= maxBytes {
		return s
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}

// SaveEinkProbe stores or replaces the sanitized hardware probe snapshot for deviceID,
// retaining at most the 3 most recently updated devices within the 192 KiB file budget.
func (r *Recorder) SaveEinkProbe(deviceID, label, report string) error {
	if r == nil {
		return nil
	}
	cleanID := truncateUTF8Bytes(SanitizeToken(deviceID), 64)
	if cleanID == "" {
		return fmt.Errorf("%w: deviceId is required", ErrInvalidEinkProbe)
	}
	cleanLabel := truncateUTF8Bytes(SanitizeText(label), 120)
	cleanReport := SanitizeMultilineText(report, maxEinkProbePerEntry)
	if cleanReport == "" {
		return fmt.Errorf("%w: report is required", ErrInvalidEinkProbe)
	}

	entry := einkProbeRecord{
		DeviceID:  cleanID,
		Label:     cleanLabel,
		UpdatedAt: time.Now().UTC().Format(time.RFC3339),
		Report:    cleanReport,
	}

	r.mu.Lock()
	defer r.mu.Unlock()

	existing := r.readEinkProbesLocked()
	records := make([]einkProbeRecord, 0, maxEinkProbeDevices)
	for _, item := range existing {
		if item.DeviceID == "" || item.DeviceID == cleanID {
			continue
		}
		records = append(records, item)
	}
	records = append(records, entry)
	if len(records) > maxEinkProbeDevices {
		records = records[len(records)-maxEinkProbeDevices:]
	}

	encoded, err := marshalBoundedEinkProbes(records, MaxEinkProbeBytes)
	if err != nil {
		return err
	}
	return r.writeEinkProbesLocked(encoded)
}

func marshalBoundedEinkProbes(records []einkProbeRecord, maxBytes int) ([]byte, error) {
	encoded, err := json.Marshal(records)
	if err != nil {
		return nil, err
	}
	if len(encoded) <= maxBytes {
		return encoded, nil
	}
	// Trim reports uniformly until serialized JSON (including escape overhead) fits strictly within maxBytes.
	trimmed := make([]einkProbeRecord, len(records))
	copy(trimmed, records)
	budget := maxBytes / max(1, len(trimmed))
	for budget > 128 {
		for i := range trimmed {
			trimmed[i].Report = truncateUTF8Bytes(trimmed[i].Report, budget)
		}
		encoded, err = json.Marshal(trimmed)
		if err != nil {
			return nil, err
		}
		if len(encoded) <= maxBytes {
			return encoded, nil
		}
		budget = (budget * 3) / 4
	}
	// Fallback: retain only the newest record trimmed to fit.
	last := trimmed[len(trimmed)-1]
	last.Report = truncateUTF8Bytes(last.Report, max(256, maxBytes/2))
	return json.Marshal([]einkProbeRecord{last})
}

func (r *Recorder) readEinkProbesLocked() []einkProbeRecord {
	if r == nil || r.einkProbePath == "" {
		return nil
	}
	raw, err := os.ReadFile(r.einkProbePath)
	if err != nil || len(raw) == 0 {
		return nil
	}
	if len(raw) > MaxEinkProbeBytes {
		raw = raw[:MaxEinkProbeBytes]
	}
	var records []einkProbeRecord
	if err := json.Unmarshal(raw, &records); err != nil {
		return nil
	}
	if len(records) > maxEinkProbeDevices {
		records = records[len(records)-maxEinkProbeDevices:]
	}
	return records
}

func (r *Recorder) writeEinkProbesLocked(data []byte) error {
	if err := os.MkdirAll(r.dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(r.dir, ".eink-probe-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, r.einkProbePath); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}
