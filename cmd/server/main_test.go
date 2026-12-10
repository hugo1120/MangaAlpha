package main

import (
	"bytes"
	"image/png"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/xJogger/fake-komga-115/internal/app"
	"github.com/xJogger/fake-komga-115/internal/httpserver"
)

func TestLocalAdminURL(t *testing.T) {
	if got := localAdminURL("0.0.0.0", 25600); got != "http://127.0.0.1:25600/" {
		t.Fatalf("wildcard URL = %q", got)
	}
	if got := localAdminURL("::", 25600); got != "http://[::1]:25600/" {
		t.Fatalf("IPv6 URL = %q", got)
	}
}

func TestBrowserCommand(t *testing.T) {
	tests := []struct {
		goos string
		name string
		args []string
	}{
		{"windows", "rundll32.exe", []string{"url.dll,FileProtocolHandler", "http://localhost"}},
		{"darwin", "open", []string{"http://localhost"}},
		{"linux", "xdg-open", []string{"http://localhost"}},
	}
	for _, test := range tests {
		t.Run(test.goos, func(t *testing.T) {
			name, args, err := browserCommand(test.goos, "http://localhost")
			if err != nil {
				t.Fatal(err)
			}
			if name != test.name || !reflect.DeepEqual(args, test.args) {
				t.Fatalf("command = %q %#v", name, args)
			}
		})
	}
	if _, _, err := browserCommand("plan9", "http://localhost"); err == nil {
		t.Fatal("unsupported platform must return an error")
	}
}

func TestResizePNGForIcon(t *testing.T) {
	raw := httpserver.AppIconPNG()
	if len(raw) == 0 {
		t.Fatal("embedded AppIconPNG must not be empty")
	}
	scaled := resizePNGForIcon(raw, 64)
	img, err := png.Decode(bytes.NewReader(scaled))
	if err != nil {
		t.Fatalf("scaled PNG decode failed: %v", err)
	}
	b := img.Bounds()
	if b.Dx() > 64 || b.Dy() > 64 || b.Dx() <= 0 || b.Dy() <= 0 {
		t.Fatalf("unexpected scaled icon dimensions: %dx%d", b.Dx(), b.Dy())
	}
}

func TestRollingLogWriterRotation(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "mangaalpha.log")
	w, err := newRollingLogWriter(logPath, 32)
	if err != nil {
		t.Fatalf("newRollingLogWriter: %v", err)
	}
	defer w.Close()
	if _, err := w.Write([]byte("0123456789abcdef0123456789abcdef")); err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write([]byte("rotated-entry\n")); err != nil {
		t.Fatal(err)
	}
	cur, err := os.ReadFile(logPath)
	if err != nil || string(cur) != "rotated-entry\n" {
		t.Fatalf("unexpected active log: %q err=%v", cur, err)
	}
	bak, err := os.ReadFile(logPath + ".1")
	if err != nil || len(bak) != 32 {
		t.Fatalf("unexpected backup log: len=%d err=%v", len(bak), err)
	}
}

func TestResolvePortManagedByPriority(t *testing.T) {
	cases := []struct {
		name            string
		goos            string
		loopbackToken   string
		inDocker        bool
		explicitCLIPort bool
		hasEnvPort      bool
		want            string
	}{
		{"editable desktop", "linux", "", false, false, false, ""},
		{"cli overrides env", "linux", "", false, true, true, "cli"},
		{"env locks port", "windows", "", false, false, true, "env"},
		{"docker locks even with cli", "linux", "", true, true, true, "docker"},
		{"android goos locks", "android", "", false, false, false, "android"},
		{"android loopback token locks", "linux", "tok", false, false, false, "android"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := app.ResolvePortManagedBy(tc.goos, tc.loopbackToken, tc.inDocker, tc.explicitCLIPort, tc.hasEnvPort); got != tc.want {
				t.Fatalf("ResolvePortManagedBy = %q, want %q", got, tc.want)
			}
		})
	}
}
