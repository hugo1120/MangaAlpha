package diagnostics

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestSanitizeMultilineTextRedactsAndPreservesNewlines(t *testing.T) {
	raw := strings.Join([]string{
		"Device: Onyx Boox Note Air 3",
		"Endpoint: https://user:secret@nas.example.test/dav/books/01.cbz",
		"Header: Bearer superSecretToken123456 token=rawtok999",
		"IPs: lan=10.20.30.40:8080 loopback=127.0.0.1:25600",
		`Paths: /home/alice/books/vol1.cbz and C:\Users\alice\comic.zip`,
		"RefreshMode: EPD_REGAL_256 墨水屏测试",
	}, "\r\n")

	got := SanitizeMultilineText(raw, 4096)
	if strings.Count(got, "\n") != 5 {
		t.Fatalf("expected 5 newlines preserved, got %d:\n%s", strings.Count(got, "\n"), got)
	}
	for _, leaked := range []string{"user:secret", "nas.example.test", "superSecretToken123456", "rawtok999", "10.20.30.40", "/home/alice", `C:\Users\alice`} {
		if strings.Contains(got, leaked) {
			t.Fatalf("multiline sanitization leaked %q:\n%s", leaked, got)
		}
	}
	for _, kept := range []string{"Onyx Boox Note Air 3", "127.0.0.1:25600", "EPD_REGAL_256 墨水屏测试"} {
		if !strings.Contains(got, kept) {
			t.Fatalf("expected %q preserved:\n%s", kept, got)
		}
	}

	// Verify UTF-8 boundary-safe truncation.
	utf8Text := "第一行\n第二行墨水屏高刷新模式测试"
	truncated := SanitizeMultilineText(utf8Text, 16)
	if len(truncated) > 16 || !utf8.ValidString(truncated) {
		t.Fatalf("UTF-8 truncation invalid: len=%d valid=%v text=%q", len(truncated), utf8.ValidString(truncated), truncated)
	}
}

func TestRecorderEinkProbeRotationExportAndClear(t *testing.T) {
	dir := t.TempDir()
	rec, err := New(dir, false) // concise mode must still store & export E-Ink probes!
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	if st := rec.Status(); st.HasEinkProbe {
		t.Fatalf("fresh recorder unexpectedly has eink probe: %+v", st)
	}

	// Save 4 devices -> oldest (dev-1) must be rotated out, keeping at most 3 devices.
	for i := 1; i <= 4; i++ {
		report := fmt.Sprintf("model=EInk-%d\nurl=http://10.0.0.%d:8080/secret\nmode=REGAL\n", i, i)
		if err := rec.SaveEinkProbe(fmt.Sprintf("dev-%d", i), fmt.Sprintf("Reader %d", i), report); err != nil {
			t.Fatalf("SaveEinkProbe dev-%d: %v", i, err)
		}
	}

	// Overwrite dev-2 in place (still 3 total, dev-2 updated with new content).
	if err := rec.SaveEinkProbe("dev-2", "Reader 2 Updated", "model=EInk-2-v2\ntoken=should_be_redacted\n"); err != nil {
		t.Fatalf("overwrite dev-2: %v", err)
	}

	st := rec.Status()
	if !st.HasEinkProbe {
		t.Fatalf("expected HasEinkProbe=true, got %+v", st)
	}

	// Write a simulated Android native log to verify section ordering.
	if err := os.WriteFile(filepath.Join(rec.Dir(), androidEventsFileName), []byte(`{"stage":"android_test"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	exported := rec.ExportText(100)
	androidIdx := strings.Index(exported, "## Android Native Events")
	probeIdx := strings.Index(exported, "## E-Ink Hardware Probe")
	if androidIdx < 0 || probeIdx < 0 || probeIdx <= androidIdx {
		t.Fatalf("expected ## E-Ink Hardware Probe after ## Android Native Events:\n%s", exported)
	}
	if strings.Contains(exported, "dev-1") || strings.Contains(exported, "model=EInk-1") {
		t.Fatalf("oldest device dev-1 should have been evicted:\n%s", exported)
	}
	for _, want := range []string{"dev-2", "Reader 2 Updated", "model=EInk-2-v2", "dev-3", "dev-4"} {
		if !strings.Contains(exported, want) {
			t.Fatalf("export missing %q:\n%s", want, exported)
		}
	}
	for _, leaked := range []string{"10.0.0.", "should_be_redacted"} {
		if strings.Contains(exported, leaked) {
			t.Fatalf("export leaked %q:\n%s", leaked, exported)
		}
	}

	// 40+ KiB multi-device snapshots (up to 56 KiB per device) must preserve trailing
	// [BINARY_SYMBOLS] intact across save and export while staying strictly <= 192 KiB on disk.
	body45KiB := strings.Repeat("eink-hw-capability-line=0123456789abcdef\n", 1100) // ~45 KiB
	for i := 1; i <= 3; i++ {
		tail := fmt.Sprintf("[BINARY_SYMBOLS]\nsym_device_%d_epd_refresh_full\nsym_device_%d_epd_regal_mode\n", i, i)
		if err := rec.SaveEinkProbe(fmt.Sprintf("big-%d", i), fmt.Sprintf("Big %d", i), body45KiB+tail); err != nil {
			t.Fatalf("SaveEinkProbe big-%d: %v", i, err)
		}
	}
	info, err := os.Stat(rec.einkProbePath)
	if err != nil {
		t.Fatalf("stat eink-probe.txt: %v", err)
	}
	if info.Size() > MaxEinkProbeBytes {
		t.Fatalf("eink-probe.txt size = %d, exceeds %d byte cap", info.Size(), MaxEinkProbeBytes)
	}
	exportedBig := rec.ExportText(100)
	for i := 1; i <= 3; i++ {
		for _, want := range []string{
			"[BINARY_SYMBOLS]",
			fmt.Sprintf("sym_device_%d_epd_refresh_full", i),
			fmt.Sprintf("sym_device_%d_epd_regal_mode", i),
		} {
			if !strings.Contains(exportedBig, want) {
				t.Fatalf("45+ KiB export truncated %q for big-%d", want, i)
			}
		}
	}

	// Oversized reports beyond 56 KiB / 192 KiB total remain strictly bounded <= MaxEinkProbeBytes on disk.
	hugeReport := strings.Repeat("oversized-probe-line=0123456789abcdef\n", 2000) // ~76 KiB
	for i := 1; i <= 3; i++ {
		if err := rec.SaveEinkProbe(fmt.Sprintf("huge-%d", i), "Huge", hugeReport); err != nil {
			t.Fatalf("SaveEinkProbe huge-%d: %v", i, err)
		}
	}
	infoHuge, err := os.Stat(rec.einkProbePath)
	if err != nil {
		t.Fatalf("stat eink-probe.txt (huge): %v", err)
	}
	if infoHuge.Size() > MaxEinkProbeBytes {
		t.Fatalf("eink-probe.txt huge size = %d, exceeds %d byte cap", infoHuge.Size(), MaxEinkProbeBytes)
	}

	// Clear must remove eink-probe.txt and reset HasEinkProbe.
	if err := rec.Clear(); err != nil {
		t.Fatalf("Clear: %v", err)
	}
	if st := rec.Status(); st.HasEinkProbe {
		t.Fatalf("HasEinkProbe should be false after Clear: %+v", st)
	}
	if _, err := os.Stat(rec.einkProbePath); !os.IsNotExist(err) {
		t.Fatalf("eink-probe.txt should be removed after Clear, err=%v", err)
	}
	if strings.Contains(rec.ExportText(100), "## E-Ink Hardware Probe") {
		t.Fatal("ExportText should omit ## E-Ink Hardware Probe after Clear")
	}
}
