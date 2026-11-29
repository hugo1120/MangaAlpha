package database

import (
	"context"
	"errors"
	"strings"
	"time"

	"modernc.org/sqlite"
)

// IsBusyError reports SQLite write contention, including extended result codes.
func IsBusyError(err error) bool {
	if err == nil {
		return false
	}
	var sqliteErr *sqlite.Error
	if errors.As(err, &sqliteErr) {
		switch sqliteErr.Code() & 0xff {
		case 5, 6: // SQLITE_BUSY, SQLITE_LOCKED
			return true
		}
	}
	message := strings.ToLower(err.Error())
	return strings.Contains(message, "database is locked") ||
		strings.Contains(message, "database table is locked") ||
		strings.Contains(message, "sqlite_busy") ||
		strings.Contains(message, "sqlite_locked")
}

// RetryOnBusy retries an operation that can safely be repeated after SQLITE_BUSY or SQLITE_LOCKED.
// maxAttempts includes the first call. The operation should use ctx for any blocking work.
func RetryOnBusy(ctx context.Context, maxAttempts int, fn func() error) error {
	backoff := 50 * time.Millisecond
	for attempt := 1; ; attempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		err := fn()
		if !IsBusyError(err) {
			return err
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if attempt >= maxAttempts {
			return err
		}
		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
		backoff = min(2*backoff, time.Second)
	}
}

func RetryOnBusyDefault(ctx context.Context, fn func() error) error {
	return RetryOnBusy(ctx, 8, fn)
}
