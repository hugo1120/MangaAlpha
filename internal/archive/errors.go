package archive

import (
	"errors"
	"fmt"
)

type archiveDiagnosticError struct {
	message string
	code    string
}

func (e archiveDiagnosticError) Error() string          { return e.message }
func (e archiveDiagnosticError) DiagnosticCode() string { return e.code }

var (
	ErrRangeNotSupported       = errors.New("the 115 download URL does not support HTTP Range")
	ErrUnsupportedArchive      = errors.New("unsupported comic archive format")
	ErrInvalidPDF              = archiveDiagnosticError{"cannot parse PDF", "PDF_ERROR"}
	ErrEncryptedPDF            = archiveDiagnosticError{"此 PDF 已设打开密码，暂不支持读取", "ENCRYPTED_ARCHIVE"}
	ErrInvalidEPUB             = archiveDiagnosticError{"EPUB 文件结构损坏或缺少必要目录信息", "INVALID_EPUB"}
	ErrEPUBDRMUnsupported      = archiveDiagnosticError{"此 EPUB 受 DRM 加密保护，暂不支持在线阅读", "EPUB_DRM_UNSUPPORTED"}
	ErrEPUBReflowUnsupported   = archiveDiagnosticError{"此 EPUB 为文字重排书籍，暂不支持漫画分页阅读，请下载原文件或使用 Kobo/OPDS 阅读", "EPUB_REFLOW_UNSUPPORTED"}
	ErrInvalidZIP              = errors.New("cannot parse ZIP/CBZ central directory")
	ErrPageTooLarge            = errors.New("the page exceeds the configured maximum page size")
	ErrUnsupportedZIP          = errors.New("the ZIP contains an unsupported image entry")
	ErrInvalidRAR              = errors.New("cannot parse RAR/CBR archive")
	ErrSolidRAR                = errors.New("solid RAR/CBR archives are not supported")
	ErrEncryptedRAR            = errors.New("encrypted RAR/CBR archives require a password")
	ErrArchivePasswordRequired = errors.New("this archive is encrypted; please enter the password to unlock it")
	ErrArchivePasswordInvalid  = errors.New("incorrect archive password")
	ErrMultiVolumeRAR          = errors.New("multi-volume RAR/CBR archives are not supported")
	ErrUnsupportedRAR          = errors.New("the RAR/CBR archive uses an unsupported feature")
)

// ErrArchivePasswordBindingInvalid signals a remembered ZIP password that failed cold validation.
var ErrArchivePasswordBindingInvalid = fmt.Errorf("remembered password failed verification: %w", ErrArchivePasswordInvalid)
