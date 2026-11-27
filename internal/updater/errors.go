package updater

import (
	"context"
	"errors"
	"fmt"
	"os"
	"syscall"

	"github.com/xJogger/fake-komga-115/internal/diagnostics"
)

// UpdateError reports a fixed operation description and an allowlisted reason.
// Do not pass external values such as paths, URLs, or subprocess output as the operation.
func UpdateError(operation string, err error) error {
	if err == nil {
		return nil
	}
	return &updateError{operation: operation, cause: err}
}

type updateError struct {
	operation string
	cause     error
}

func (e *updateError) Error() string {
	return fmt.Sprintf("%s（%s）", e.operation, updateErrorReason(e.cause))
}

func (e *updateError) Unwrap() error { return e.cause }

func updateErrorReason(err error) string {
	switch {
	case errors.Is(err, os.ErrPermission):
		return "权限不足"
	case errors.Is(err, os.ErrNotExist):
		return "文件或目录不存在"
	case errors.Is(err, os.ErrExist):
		return "文件或目录已存在"
	case errors.Is(err, syscall.ENOSPC):
		return "磁盘空间不足"
	case errors.Is(err, context.Canceled):
		return "操作已取消"
	case errors.Is(err, errUpdateChecksumMismatch):
		return "SHA-256 校验不匹配"
	}
	switch diagnostics.ClassifyError(err) {
	case "TIMEOUT":
		return "操作超时"
	case "DNS_ERROR":
		return "域名解析失败"
	case "TLS_ERROR":
		return "TLS 校验失败"
	case "CONN_REFUSED", "CONN_RESET":
		return "网络连接中断或被拒绝"
	case "AUTH_FAILED":
		return "远端拒绝访问"
	case "NOT_FOUND":
		return "所需资源不存在"
	case "RATE_LIMITED":
		return "远端限制了请求频率"
	default:
		return "操作未完成"
	}
}
