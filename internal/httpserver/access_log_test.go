package httpserver

import (
	"bytes"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestRequestLoggerRedactsKoboToken(t *testing.T) {
	var logBuf bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelInfo}))
	srv := &Server{logger: logger}

	handler := srv.requestLogger(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "unauth") {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))

	cases := []struct {
		name     string
		target   string
		wantPath string
		secrets  []string
		status   int
	}{
		{
			name:     "sync endpoint",
			target:   "/kobo/superSecretKoboToken12345/v1/library/sync",
			wantPath: "path=/kobo/{token}/v1/library/sync",
			secrets:  []string{"superSecretKoboToken12345"},
			status:   http.StatusOK,
		},
		{
			name:     "unauthorized init",
			target:   "/kobo/unauthSecretToken98765/v1/initialization",
			wantPath: "path=/kobo/{token}/v1/initialization",
			secrets:  []string{"unauthSecretToken98765"},
			status:   http.StatusUnauthorized,
		},
		{
			name:     "percent-encoded slash inside token",
			target:   "/kobo/partOne%2FpartTwoSecret/v1/books/comic:1/download",
			wantPath: "path=/kobo/{token}/v1/books/comic:1/download",
			secrets:  []string{"partOne", "partTwoSecret"},
			status:   http.StatusOK,
		},
		{
			name:     "bare token segment",
			target:   "/kobo/bareTokenSecretOnly",
			wantPath: "path=/kobo/{token}",
			secrets:  []string{"bareTokenSecretOnly"},
			status:   http.StatusOK,
		},
		{
			name:     "non-kobo route unchanged",
			target:   "/health",
			wantPath: "path=/health",
			status:   http.StatusOK,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			logBuf.Reset()
			req := httptest.NewRequest(http.MethodGet, tc.target, nil)
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != tc.status {
				t.Fatalf("status=%d want %d", rec.Code, tc.status)
			}
			line := logBuf.String()
			if !strings.Contains(line, tc.wantPath) {
				t.Fatalf("expected log line to contain %q, got:\n%s", tc.wantPath, line)
			}
			for _, secret := range tc.secrets {
				if strings.Contains(line, secret) {
					t.Fatalf("access log leaked raw Kobo token %q:\n%s", secret, line)
				}
			}
		})
	}
}
