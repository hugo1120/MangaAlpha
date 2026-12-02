//go:build !windows

package updater

import (
	"errors"
	"io"
	"os"
	"path/filepath"
)

// ApplyUnixPlan atomically installs the staged executable according to the probed Unix layout
// (standalone binary or current -> releases/<ver>/<bin> symlink directory).
// It returns a rollback callback and the executable path to invoke with syscall.Exec.
func ApplyUnixPlan(plan SelfUpdatePlan) (rollback func() error, execTarget string, err error) {
	defer plan.CleanupStaging()
	switch plan.Layout {
	case LayoutStandalone:
		return applyUnixStandalone(plan)
	case LayoutSymlinkCurrent:
		return applyUnixSymlinkCurrent(plan)
	default:
		return nil, "", errors.New("不支持当前 Unix 自升级布局")
	}
}

func applyUnixStandalone(plan SelfUpdatePlan) (func() error, string, error) {
	target := filepath.Clean(plan.TargetBinPath)
	staged := filepath.Clean(plan.StagedBinPath)
	if err := os.Chmod(staged, 0o755); err != nil {
		return nil, "", UpdateError("设置新程序文件权限失败", err)
	}

	prevPath := target + ".prev"
	_ = os.Remove(prevPath)
	if err := backupExecutableCopyOrLink(target, prevPath); err != nil {
		return nil, "", UpdateError("保留旧程序失败", err)
	}

	if err := os.Rename(staged, target); err != nil {
		_ = os.Remove(prevPath)
		return nil, "", UpdateError("替换程序文件失败", err)
	}
	rollback := func() error {
		if _, err := os.Stat(prevPath); err != nil {
			return err
		}
		return os.Rename(prevPath, target)
	}
	return rollback, target, nil
}

func applyUnixSymlinkCurrent(plan SelfUpdatePlan) (rollback func() error, execTarget string, err error) {
	prevTarget, err := os.Readlink(plan.CurrentLinkPath)
	if err != nil {
		return nil, "", UpdateError("读取当前版本链接失败", err)
	}
	if plan.CurrentRelDir != "" {
		currentDir, err := filepath.EvalSymlinks(plan.CurrentLinkPath)
		if err != nil {
			return nil, "", UpdateError("确认当前版本目录失败", err)
		}
		if currentDir != plan.CurrentRelDir {
			return nil, "", errors.New("当前版本目录已被其他进程更改")
		}
	}
	if !filepath.IsLocal(plan.TargetVersion) || filepath.Base(plan.TargetVersion) != plan.TargetVersion ||
		!filepath.IsLocal(plan.BinaryName) || filepath.Base(plan.BinaryName) != plan.BinaryName {
		return nil, "", errors.New("版本目录或程序文件名无效")
	}
	staged := filepath.Clean(plan.StagedBinPath)
	if err := os.Chmod(staged, 0o755); err != nil {
		return nil, "", UpdateError("设置新程序文件权限失败", err)
	}

	targetVerDir := filepath.Join(plan.ReleasesDir, plan.TargetVersion)
	if _, err := os.Lstat(targetVerDir); err == nil {
		return nil, "", errors.New("目标版本目录已存在")
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, "", UpdateError("检查目标版本目录失败", err)
	}
	if err := os.Mkdir(targetVerDir, 0o755); err != nil {
		return nil, "", UpdateError("创建目标版本目录失败", err)
	}
	dstBin := filepath.Join(targetVerDir, plan.BinaryName)
	removeRelease := func() {
		_ = os.Remove(dstBin)
		_ = os.Remove(targetVerDir)
	}
	defer func() {
		if err != nil {
			removeRelease()
		}
	}()
	if err := os.Rename(staged, dstBin); err != nil {
		return nil, "", UpdateError("安装新版本程序文件失败", err)
	}

	newTarget := filepath.Join("releases", plan.TargetVersion)
	if filepath.IsAbs(prevTarget) {
		newTarget = targetVerDir
	}
	if err := replaceCurrentLink(plan, prevTarget, newTarget); err != nil {
		return nil, "", err
	}
	rollback = func() error {
		if err := replaceCurrentLink(plan, newTarget, prevTarget); err != nil {
			return err
		}
		removeRelease()
		return nil
	}
	return rollback, filepath.Join(plan.CurrentLinkPath, plan.BinaryName), nil
}

func replaceCurrentLink(plan SelfUpdatePlan, previous, next string) error {
	// Stage the link on the same mount as current, separately from the executable.
	dir, err := os.MkdirTemp(plan.BaseDir, StagingDirPrefix)
	if err != nil {
		return UpdateError("创建链接暂存目录失败", err)
	}
	defer os.RemoveAll(dir)
	link := filepath.Join(dir, "current")
	if err := os.Symlink(next, link); err != nil {
		return UpdateError("创建版本链接失败", err)
	}
	if target, err := os.Readlink(plan.CurrentLinkPath); err != nil {
		return UpdateError("重新读取当前版本链接失败", err)
	} else if target != previous {
		return errors.New("当前版本链接已被其他进程更改")
	}
	if err := os.Rename(link, plan.CurrentLinkPath); err != nil {
		return UpdateError("切换当前版本链接失败", err)
	}
	return nil
}

func backupExecutableCopyOrLink(src, dst string) error {
	if err := os.Link(src, dst); err == nil {
		return nil
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	tmp := dst + ".tmp"
	_ = os.Remove(tmp)
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, dst); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}
