package diagnostics_test

import (
	"fmt"
	"io"
	"testing"

	"github.com/xJogger/fake-komga-115/internal/archive"
	"github.com/xJogger/fake-komga-115/internal/diagnostics"
)

func TestClassifyPDFErrors(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want string
	}{
		{archive.ErrEncryptedPDF, "ENCRYPTED_ARCHIVE"},
		{fmt.Errorf("read page: %w", archive.ErrEncryptedPDF), "ENCRYPTED_ARCHIVE"},
		{archive.ErrInvalidPDF, "PDF_ERROR"},
		{fmt.Errorf("cross-reference: %w: %w", archive.ErrInvalidPDF, io.ErrUnexpectedEOF), "PDF_ERROR"},
	} {
		if got := diagnostics.ClassifyError(tc.err); got != tc.want {
			t.Errorf("ClassifyError(%v) = %s, want %s", tc.err, got, tc.want)
		}
	}
}
