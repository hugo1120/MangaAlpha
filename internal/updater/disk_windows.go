//go:build windows

package updater

import (
	"errors"
	"math"
	"os"
	"path/filepath"

	"golang.org/x/sys/windows"
)

// FreeSpaceBytes returns the available disk space in bytes for dir,
// walking up to the nearest existing ancestor directory if dir does not exist yet.
func FreeSpaceBytes(dir string) (int64, error) {
	cur := filepath.Clean(dir)
	if cur == "" || cur == "." {
		if wd, err := os.Getwd(); err == nil {
			cur = wd
		}
	}
	for {
		info, err := os.Stat(cur)
		if err == nil && info.IsDir() {
			break
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			if err != nil {
				return 0, err
			}
			return 0, errors.New("unable to locate directory for disk space check")
		}
		cur = parent
	}
	ptr, err := windows.UTF16PtrFromString(cur)
	if err != nil {
		return 0, err
	}
	var freeAvail, totalBytes, totalFree uint64
	if err := windows.GetDiskFreeSpaceEx(ptr, &freeAvail, &totalBytes, &totalFree); err != nil {
		return 0, err
	}
	if freeAvail > math.MaxInt64 {
		return math.MaxInt64, nil
	}
	return int64(freeAvail), nil
}
