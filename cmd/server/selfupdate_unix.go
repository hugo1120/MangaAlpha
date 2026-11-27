//go:build !windows

package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"syscall"
	"time"

	"github.com/xJogger/fake-komga-115/internal/updater"
)

func cleanupStaleUpdateFilesForCurrentExe() {
	exe, err := os.Executable()
	if err != nil {
		return
	}
	now := time.Now()
	cleanupStaleUpdateDirs(filepath.Dir(exe), now)
	if base := updater.CurrentReleaseBase(exe); base != "" {
		cleanupStaleUpdateDirs(base, now)
	}
}

func cleanupPreviousExecutableForCurrentExe() {}

func waitForPIDExit(pid int, timeout time.Duration) {
	if pid <= 0 {
		return
	}
	deadline := time.Now().Add(timeout)
	for {
		err := syscall.Kill(pid, 0)
		if err != nil && err != syscall.EPERM {
			return
		}
		if time.Now().After(deadline) {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func applySelfUpdateAndRestart(plan updater.SelfUpdatePlan, origArgs, environ []string, _ bool) error {
	if runtime.GOOS == "android" {
		return fmt.Errorf("self-update restart is not supported on android")
	}
	previousExe, _ := os.Executable()
	rollback, execTarget, err := updater.ApplyUnixPlan(plan)
	if err != nil {
		if previousExe == "" {
			return err
		}
		_, _ = fmt.Fprintln(os.Stderr, err, "正在重新启动旧版本。")
		return errors.Join(err, updater.UpdateError("重新启动旧版本失败", syscall.Exec(previousExe, origArgs, environ)))
	}
	return execWithRollback(execTarget, origArgs, environ, rollback, syscall.Exec)
}

func execWithRollback(target string, args, environ []string, rollback func() error, exec func(string, []string, []string) error) error {
	if len(args) == 0 {
		args = []string{target}
	}
	execErr := updater.UpdateError("启动新版本失败", exec(target, args, environ))
	if execErr == nil {
		return nil
	}
	if err := rollback(); err != nil {
		return errors.Join(execErr, updater.UpdateError("恢复旧版本失败", err))
	}
	_, _ = fmt.Fprintln(os.Stderr, execErr, "已恢复旧版本文件，正在重启。")
	// Restoring the executable or current link makes target resolve to the old binary.
	if err := exec(target, args, environ); err != nil {
		return errors.Join(execErr, updater.UpdateError("重新启动旧版本失败", err))
	}
	return nil
}
