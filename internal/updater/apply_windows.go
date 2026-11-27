//go:build windows

package updater

import (
	"errors"
	"os"
	"path/filepath"
)

// ApplyWindowsSwap retains the running executable until the replacement starts listening.
func ApplyWindowsSwap(plan SelfUpdatePlan) (rollback func() error, targetPath string, err error) {
	defer plan.CleanupStaging()
	target := filepath.Clean(plan.TargetBinPath)
	staged := filepath.Clean(plan.StagedBinPath)
	oldPath := target + ".old"

	if _, err := os.Lstat(oldPath); err == nil {
		return nil, "", errors.New("上一次升级的旧程序文件仍然存在")
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, "", UpdateError("检查旧程序文件失败", err)
	}
	if err := os.Rename(target, oldPath); err != nil {
		return nil, "", UpdateError("保留旧程序失败", err)
	}
	rollback = func() error {
		return UpdateError("恢复旧程序失败", os.Rename(oldPath, target))
	}
	if err := os.Rename(staged, target); err != nil {
		return nil, "", errors.Join(UpdateError("替换程序文件失败", err), rollback())
	}
	return rollback, target, nil
}
