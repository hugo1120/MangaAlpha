package main

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/xJogger/fake-komga-115/internal/updater"
)

// dataDir is empty when the original command explicitly set --data-dir.
func pinRestartDataDir(args []string, dataDir string) []string {
	if dataDir == "" {
		return args
	}
	if len(args) == 0 {
		args = []string{"mangaalpha"}
	}
	out := make([]string, 0, len(args)+1)
	out = append(out, args[0], "--data-dir="+dataDir)
	return append(out, args[1:]...)
}

func buildWindowsRestartArgs(origArgs []string, currentPID int) []string {
	out := make([]string, 0, len(origArgs)+3)
	var trailing []string
	for i := 0; i < len(origArgs); i++ {
		arg := origArgs[i]
		if arg == "--" || arg == "-" || !strings.HasPrefix(arg, "-") {
			trailing = origArgs[i:]
			break
		}
		name := strings.TrimPrefix(strings.TrimPrefix(arg, "-"), "-")
		name, _, hasValue := strings.Cut(name, "=")
		switch name {
		case "wait-pid":
			if !hasValue && i+1 < len(origArgs) {
				i++
			}
		case "open-browser":
			if !hasValue && i+1 < len(origArgs) && isBoolToken(origArgs[i+1]) {
				i++
			}
		default:
			out = append(out, arg)
			// Keep string and integer flag values even when they begin with a dash.
			switch name {
			case "host", "port", "data-dir", "trusted-proxies":
				if !hasValue && i+1 < len(origArgs) {
					i++
					out = append(out, origArgs[i])
				}
			}
		}
	}
	if currentPID > 0 {
		out = append(out, "--wait-pid", strconv.Itoa(currentPID))
	}
	out = append(out, "--open-browser=false")
	return append(out, trailing...)
}

func isBoolToken(raw string) bool {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "true", "false", "1", "0":
		return true
	default:
		return false
	}
}

// A staging directory can belong to another instance sharing this installation.
func cleanupStaleUpdateDirs(dir string, now time.Time) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	cutoff := now.Add(-time.Hour)
	for _, entry := range entries {
		if !entry.IsDir() || !strings.HasPrefix(entry.Name(), updater.StagingDirPrefix) {
			continue
		}
		if info, err := entry.Info(); err == nil && info.ModTime().Before(cutoff) {
			_ = os.RemoveAll(filepath.Join(dir, entry.Name()))
		}
	}
}
