package httpserver

import (
	"context"
	"net/http"

	"github.com/xJogger/fake-komga-115/internal/netguard"
)

func offlineDownloadContext(r *http.Request, allowCellular bool) context.Context {
	if allowCellular || r.URL.Query().Get("allow_cellular") == "1" {
		return netguard.WithCellularPermission(r.Context())
	}
	return r.Context()
}

func writeCellularConfirmation(w http.ResponseWriter) {
	writeJSON(w, http.StatusConflict, map[string]string{
		"error": netguard.ErrCellularConfirmRequired.Error(),
		"code":  "CELLULAR_CONFIRM_REQUIRED",
	})
}
