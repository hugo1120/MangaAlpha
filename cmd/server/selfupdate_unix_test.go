//go:build !windows

package main

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/xJogger/fake-komga-115/internal/updater"
)

func TestExecWithRollbackRestartsPreviousExecutable(t *testing.T) {
	target := "mangaalpha"
	args := pinRestartDataDir([]string{"./mangaalpha", "--port", "25601"}, t.TempDir())
	env := []string{"SYNTHETIC_TEST=1"}
	install := filepath.Join(t.TempDir(), "example installation")
	newErr := &os.PathError{Op: "exec", Path: filepath.Join(install, "mangaalpha"), Err: os.ErrPermission}
	rollbackErr := &os.LinkError{Op: "rename", Old: filepath.Join(install, "previous"), New: target, Err: os.ErrNotExist}
	for _, tc := range []struct {
		name    string
		restore error
		calls   int
	}{{"restart after rollback", nil, 2}, {"report rollback failure", rollbackErr, 1}} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			restored := false
			err := execWithRollback(target, args, env, func() error {
				restored = true
				return tc.restore
			}, func(path string, gotArgs, gotEnv []string) error {
				calls++
				if path != target || !reflect.DeepEqual(gotArgs, args) || !reflect.DeepEqual(gotEnv, env) {
					t.Fatal("exec did not preserve the target, arguments and environment")
				}
				if calls == 1 {
					return newErr
				}
				if !restored {
					t.Fatal("previous version was started before rollback")
				}
				return nil
			})
			if calls != tc.calls || !restored {
				t.Fatalf("exec calls=%d, rollback=%v", calls, restored)
			}
			if tc.restore == nil && err != nil {
				t.Fatalf("restart after rollback failed: %v", err)
			}
			if tc.restore != nil && (!errors.Is(err, newErr) || !errors.Is(err, tc.restore) ||
				strings.Contains(err.Error(), "example installation")) {
				t.Fatalf("expected both sanitized failure causes, got %v", err)
			}
		})
	}
}

func TestUnixRestartArgsPinDataThroughCurrent(t *testing.T) {
	root := t.TempDir()
	oldRelease := filepath.Join(root, "releases", "old")
	newRelease := filepath.Join(root, "releases", "new")
	oldData := filepath.Join(oldRelease, "data")
	for _, dir := range []string{oldData, newRelease} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	current := filepath.Join(root, "current")
	alias := filepath.Join(root, "alias")
	for link, target := range map[string]string{current: oldRelease, alias: current} {
		if err := os.Symlink(target, link); err != nil {
			t.Fatal(err)
		}
	}
	plan := updater.SelfUpdatePlan{Layout: updater.LayoutSymlinkCurrent, CurrentLinkPath: current}
	args := []string{"./mangaalpha", "--port", "25600", "--", "--data-dir=ignored"}
	got, err := unixRestartArgs(plan, args, filepath.Join(alias, "data"))
	if err != nil {
		t.Fatal(err)
	}
	explicit := []string{"./mangaalpha", "--data-dir=custom"}
	if got, err := unixRestartArgs(plan, explicit, ""); err != nil || !reflect.DeepEqual(got, explicit) {
		t.Fatalf("explicit restart args = %q, error %v", got, err)
	}
	if err := os.Remove(current); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(newRelease, current); err != nil {
		t.Fatal(err)
	}
	pinned, ok := strings.CutPrefix(got[1], "--data-dir=")
	if !ok || !filepath.IsAbs(pinned) || got[0] != args[0] || !reflect.DeepEqual(got[2:], args[1:]) {
		t.Fatalf("unexpected restart args: %q", got)
	}
	stat, err := os.Stat(pinned)
	if err != nil {
		t.Fatal(err)
	}
	oldStat, err := os.Stat(oldData)
	if err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(stat, oldStat) {
		t.Fatalf("pinned data dir %q changed after current switched", pinned)
	}
}
