//go:build !windows

package main

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestExecWithRollbackRestartsPreviousExecutable(t *testing.T) {
	target := "mangaalpha"
	args := []string{"./mangaalpha", "--port", "25601"}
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
