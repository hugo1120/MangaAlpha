package database

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"testing"
	"time"
)

func TestIsBusyError(t *testing.T) {
	for _, message := range []string{"database is locked", "SQLITE_BUSY_SNAPSHOT", "database table is locked", "SQLITE_LOCKED"} {
		if !IsBusyError(fmt.Errorf("write: %w", errors.New(message))) {
			t.Errorf("did not recognize %q", message)
		}
	}
	if IsBusyError(nil) || IsBusyError(sql.ErrNoRows) || IsBusyError(errors.New("database is closed")) {
		t.Fatal("classified an unrelated error as busy")
	}

	ctx := t.Context()
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(filepath.Join(t.TempDir(), "busy.db"))+"?_txlock=immediate")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	other, err := db.BeginTx(ctx, nil)
	if err == nil {
		other.Rollback()
		t.Fatal("two simultaneous SQLite transactions acquired the write lock")
	}
	if !IsBusyError(fmt.Errorf("begin transaction: %w", err)) {
		t.Fatalf("did not recognize the SQLite driver error: %v", err)
	}
}

func TestRetryOnBusy(t *testing.T) {
	busy := errors.New("SQLITE_BUSY")
	t.Run("eventual success", func(t *testing.T) {
		attempts := 0
		err := RetryOnBusyDefault(t.Context(), func() error {
			attempts++
			if attempts < 3 {
				return busy
			}
			return nil
		})
		if err != nil || attempts != 3 {
			t.Fatalf("attempts=%d err=%v", attempts, err)
		}
	})
	t.Run("non-busy and exhaustion", func(t *testing.T) {
		for _, test := range []struct {
			err  error
			want int
		}{{sql.ErrNoRows, 1}, {busy, 2}} {
			attempts := 0
			err := RetryOnBusy(t.Context(), 2, func() error {
				attempts++
				return test.err
			})
			if !errors.Is(err, test.err) || attempts != test.want {
				t.Fatalf("attempts=%d want=%d err=%v", attempts, test.want, err)
			}
		}
	})
	t.Run("cancel before attempting", func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		err := RetryOnBusyDefault(ctx, func() error {
			t.Fatal("callback called for a canceled context")
			return nil
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err=%v", err)
		}
	})
	t.Run("cancel during backoff", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
		defer cancel()
		attempts := 0
		err := RetryOnBusyDefault(ctx, func() error {
			attempts++
			return busy
		})
		if !errors.Is(err, context.DeadlineExceeded) || attempts != 1 {
			t.Fatalf("attempts=%d err=%v", attempts, err)
		}
	})
}
