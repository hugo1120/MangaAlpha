package main

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

func TestBuildWindowsRestartArgs(t *testing.T) {
	cases := []struct {
		name string
		orig []string
		pid  int
		want []string
	}{
		{
			name: "empty args adds wait-pid and open-browser=false",
			orig: nil,
			pid:  4321,
			want: []string{"--wait-pid", "4321", "--open-browser=false"},
		},
		{
			name: "preserves server flags and overrides open-browser and prior wait-pid",
			orig: []string{
				"--host", "127.0.0.1",
				"--port=25601",
				"--open-browser=true",
				"--wait-pid", "999",
				"--no-tray",
				"--data-dir", `C:\MangaAlpha\data`,
			},
			pid: 8888,
			want: []string{
				"--host", "127.0.0.1",
				"--port=25601",
				"--no-tray",
				"--data-dir", `C:\MangaAlpha\data`,
				"--wait-pid", "8888",
				"--open-browser=false",
			},
		},
		{
			name: "inserts restart flags ahead of the terminator",
			orig: []string{"--no-tray", "--", "--open-browser=true", "--wait-pid", "123"},
			pid:  777,
			want: []string{"--no-tray", "--wait-pid", "777", "--open-browser=false", "--", "--open-browser=true", "--wait-pid", "123"},
		},
		{
			name: "handles single-dash bool and equals variants",
			orig: []string{"-open-browser", "-wait-pid=123", "--open-browser", "false", "--port", "26000"},
			pid:  777,
			want: []string{"--port", "26000", "--wait-pid", "777", "--open-browser=false"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := buildWindowsRestartArgs(tc.orig, tc.pid)
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("buildWindowsRestartArgs(%#v, %d) = %#v, want %#v", tc.orig, tc.pid, got, tc.want)
			}
		})
	}
}

func TestCleanupStaleUpdateDirs(t *testing.T) {
	dir := t.TempDir()
	oldExe := filepath.Join(dir, "mangaalpha.exe.old")
	staleDir := filepath.Join(dir, ".mangaalpha-update-stale")
	activeDir := filepath.Join(dir, ".mangaalpha-update-active")
	dataDir := filepath.Join(dir, "data")
	for _, path := range []string{staleDir, activeDir, dataDir} {
		if err := os.Mkdir(path, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(oldExe, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	oldTime := now.Add(-2 * time.Hour)
	if err := os.Chtimes(staleDir, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	cleanupStaleUpdateDirs(dir, now)
	if _, err := os.Stat(staleDir); !os.IsNotExist(err) {
		t.Fatalf("expected stale directory removed, err=%v", err)
	}
	for _, path := range []string{oldExe, activeDir, dataDir} {
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("expected file or directory retained: %v", err)
		}
	}
}

func TestWaitForPIDExitNonExistent(t *testing.T) {
	start := time.Now()
	waitForPIDExit(0, 5*time.Second)
	waitForPIDExit(-1, 5*time.Second)
	if time.Since(start) > time.Second {
		t.Fatalf("expected immediate return for invalid PID")
	}
}

func TestPinWindowsRestartDataDir(t *testing.T) {
	resolved := filepath.Join(t.TempDir(), "data with spaces")
	for _, tc := range []struct {
		name, dataDir string
		args, want    []string
	}{
		{
			name:    "implicit directory comes before separator",
			dataDir: resolved,
			args:    []string{"mangaalpha.exe", "--no-tray", "--", "--data-dir=ignored"},
			want:    []string{"--data-dir=" + resolved, "--no-tray", "--wait-pid", "42", "--open-browser=false", "--", "--data-dir=ignored"},
		},
		{
			name: "explicit directory is preserved",
			args: []string{"mangaalpha.exe", "-data-dir", "custom", "--no-tray"},
			want: []string{"-data-dir", "custom", "--no-tray", "--wait-pid", "42", "--open-browser=false"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			args := pinRestartDataDir(tc.args, tc.dataDir)
			got := buildWindowsRestartArgs(args[1:], 42)
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("restart args = %q, want %q", got, tc.want)
			}
		})
	}
}
