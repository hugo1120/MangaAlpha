// Package netguard tracks the embedded server's network state for offline downloads.
package netguard

import (
	"context"
	"errors"
	"sync/atomic"
)

var (
	metered                    atomic.Bool
	ErrCellularConfirmRequired = errors.New("当前处于移动蜂窝网络，下载离线数据可能消耗较多流量")
)

type cellularPermissionKey struct{}

func SetMetered(value bool) { metered.Store(value) }
func IsMetered() bool       { return metered.Load() }

func WithCellularPermission(ctx context.Context) context.Context {
	return context.WithValue(ctx, cellularPermissionKey{}, true)
}

func CellularAllowed(ctx context.Context) bool {
	allowed, _ := ctx.Value(cellularPermissionKey{}).(bool)
	return allowed
}

func CheckDownload(ctx context.Context) error {
	if IsMetered() && !CellularAllowed(ctx) {
		return ErrCellularConfirmRequired
	}
	return nil
}
