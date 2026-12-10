package database

import (
	"context"
	"database/sql"
	"strings"
)

const maxClientConnectionsPerUser = 64

type ClientConnection struct {
	ID           string `json:"id"`
	UserID       string `json:"userId,omitempty"`
	AuthKind     string `json:"authKind"` // "apikey" | "basic"
	APIKeyID     string `json:"apiKeyId,omitempty"`
	APIKeyName   string `json:"apiKeyName,omitempty"`
	APIKeyPrefix string `json:"apiKeyPrefix,omitempty"`
	Label        string `json:"label"`
	UserAgent    string `json:"userAgent"`
	LastPathKind string `json:"lastPathKind"` // "opds" | "komga" | "agent" | "userscript" | "api"
	CreatedAt    string `json:"createdAt"`
	LastSeenAt   string `json:"lastSeenAt"`
}

func truncateClientUserAgent(ua string) string {
	ua = strings.TrimSpace(ua)
	if len(ua) <= 512 {
		return ua
	}
	last := 0
	for i := range ua {
		if i > 512 {
			return ua[:last]
		}
		last = i
	}
	return ua[:last]
}

func DefaultClientConnectionLabel(userAgent, lastPathKind string) string {
	ua := strings.TrimSpace(userAgent)
	lower := strings.ToLower(ua)
	switch {
	case strings.Contains(lower, "fk115android"):
		return "MangaAlpha Android"
	case strings.Contains(lower, "koreader"):
		return "KOReader"
	case strings.Contains(lower, "koharia"):
		return "Koharia"
	case strings.Contains(lower, "mihon"):
		return "Mihon"
	case strings.Contains(lower, "tachimanga"):
		return "Tachimanga"
	case strings.Contains(lower, "tachiyomi"):
		return "Tachiyomi"
	case strings.Contains(lower, "komelia"):
		return "Komelia"
	case strings.Contains(lower, "kmreader"):
		return "KMReader"
	case strings.Contains(lower, "panels"):
		return "Panels"
	case strings.Contains(lower, "chunky"):
		return "Chunky"
	case strings.Contains(lower, "yacreader"):
		return "YACReader"
	case strings.Contains(lower, "cdisplayex"):
		return "CDisplayEx"
	case lastPathKind == "userscript":
		return "Bangumi 油猴脚本"
	case lastPathKind == "agent" ||
		strings.Contains(lower, "claude") ||
		strings.Contains(lower, "codex") ||
		strings.Contains(lower, "openai") ||
		strings.Contains(lower, "anthropic"):
		return "AI Agent 客户端"
	case strings.Contains(lower, "curl/"):
		return "curl 命令行"
	case strings.Contains(lower, "python-requests") ||
		strings.Contains(lower, "python/") ||
		strings.Contains(lower, "aiohttp") ||
		strings.Contains(lower, "httpx"):
		return "Python 客户端"
	}

	if strings.Contains(lower, "mozilla/") {
		browser := ""
		switch {
		case strings.Contains(lower, "edg/") || strings.Contains(lower, "edga/") || strings.Contains(lower, "edgios/"):
			browser = "Edge"
		case strings.Contains(lower, "firefox/") || strings.Contains(lower, "fxios/"):
			browser = "Firefox"
		case strings.Contains(lower, "chrome/") || strings.Contains(lower, "crios/"):
			browser = "Chrome"
		case strings.Contains(lower, "safari/"):
			browser = "Safari"
		}
		if browser != "" {
			platform := ""
			switch {
			case strings.Contains(lower, "iphone") || strings.Contains(lower, "ipad") || strings.Contains(lower, "ipod") || strings.Contains(lower, "cpu os "):
				platform = "iOS"
			case strings.Contains(lower, "android"):
				platform = "Android"
			case strings.Contains(lower, "windows"):
				platform = "Windows"
			case strings.Contains(lower, "macintosh") || strings.Contains(lower, "mac os x"):
				platform = "macOS"
			case strings.Contains(lower, "cros"):
				platform = "ChromeOS"
			case strings.Contains(lower, "linux"):
				platform = "Linux"
			}
			if platform != "" {
				return platform + " · " + browser
			}
			return browser
		}
	}

	if lastPathKind == "opds" {
		return "OPDS 阅读器"
	}
	return "外部客户端"
}

func (s *Store) RecordClientConnection(ctx context.Context, userID, authKind, apiKeyID, fingerprint, userAgent, lastPathKind string) error {
	userID = normalizeUserID(userID)
	authKind = strings.TrimSpace(authKind)
	apiKeyID = strings.TrimSpace(apiKeyID)
	fingerprint = strings.TrimSpace(fingerprint)
	if authKind == "" || fingerprint == "" {
		return nil
	}
	ua := truncateClientUserAgent(userAgent)
	lastPathKind = strings.TrimSpace(lastPathKind)
	label := DefaultClientConnectionLabel(ua, lastPathKind)
	hexID, err := randomHexID(12)
	if err != nil {
		return err
	}
	id := "cc_" + hexID
	mtx, err := s.beginTx(ctx)
	if err != nil {
		return err
	}
	defer mtx.Rollback()
	tx := mtx.tx

	now := nowText()
	result, err := tx.ExecContext(ctx, `
INSERT INTO auth_client_connections(id,user_id,auth_kind,api_key_id,client_fingerprint,label,user_agent,last_path_kind,created_at,last_seen_at)
SELECT ?,?,?,?,?,?,?,?,?,?
WHERE EXISTS (SELECT 1 FROM users WHERE id=? AND enabled=1)
  AND (? != 'apikey' OR EXISTS (SELECT 1 FROM auth_api_keys WHERE id=? AND user_id=?))
ON CONFLICT(user_id,auth_kind,api_key_id,client_fingerprint) DO UPDATE SET
  user_agent=excluded.user_agent,
  last_path_kind=excluded.last_path_kind,
  last_seen_at=excluded.last_seen_at,
  label=CASE WHEN auth_client_connections.label='' THEN excluded.label ELSE auth_client_connections.label END`,
		id, userID, authKind, apiKeyID, fingerprint, label, ua, lastPathKind, now, now,
		userID, authKind, apiKeyID, userID,
	)
	if err != nil {
		return err
	}
	if affected, err := result.RowsAffected(); err != nil || affected == 0 {
		return err
	}
	if _, err := tx.ExecContext(ctx, `
DELETE FROM auth_client_connections WHERE user_id=? AND id NOT IN (
  SELECT id FROM auth_client_connections WHERE user_id=? ORDER BY last_seen_at DESC, id ASC LIMIT ?
)`, userID, userID, maxClientConnectionsPerUser); err != nil {
		return err
	}
	return mtx.Commit()
}

func (s *Store) ListClientConnectionsForUser(ctx context.Context, userID string) ([]ClientConnection, error) {
	rows, err := s.db.QueryContext(ctx, `
SELECT c.id, c.user_id, c.auth_kind, c.api_key_id, COALESCE(k.name,''), COALESCE(k.key_prefix,''),
       c.label, c.user_agent, c.last_path_kind, c.created_at, c.last_seen_at
FROM auth_client_connections c
LEFT JOIN auth_api_keys k ON k.id = c.api_key_id AND k.user_id = c.user_id
WHERE c.user_id = ? AND (c.auth_kind != 'apikey' OR k.id IS NOT NULL)
ORDER BY c.last_seen_at DESC, c.id ASC`, normalizeUserID(userID))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]ClientConnection, 0)
	for rows.Next() {
		var item ClientConnection
		if err := rows.Scan(
			&item.ID, &item.UserID, &item.AuthKind, &item.APIKeyID, &item.APIKeyName, &item.APIKeyPrefix,
			&item.Label, &item.UserAgent, &item.LastPathKind, &item.CreatedAt, &item.LastSeenAt,
		); err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

func (s *Store) UpdateClientConnectionLabel(ctx context.Context, userID, connID string, label string) (ClientConnection, error) {
	userID = normalizeUserID(userID)
	connID = strings.TrimSpace(connID)
	if connID == "" {
		return ClientConnection{}, sql.ErrNoRows
	}
	cleanLabel, err := normalizeDeviceLabel(&label)
	if err != nil {
		return ClientConnection{}, err
	}
	mtx, err := s.beginTx(ctx)
	if err != nil {
		return ClientConnection{}, err
	}
	defer mtx.Rollback()
	tx := mtx.tx

	var item ClientConnection
	err = tx.QueryRowContext(ctx, `
SELECT c.id, c.user_id, c.auth_kind, c.api_key_id, COALESCE(k.name,''), COALESCE(k.key_prefix,''),
       c.label, c.user_agent, c.last_path_kind, c.created_at, c.last_seen_at
FROM auth_client_connections c
LEFT JOIN auth_api_keys k ON k.id = c.api_key_id AND k.user_id = c.user_id
WHERE c.user_id = ? AND c.id = ? AND (c.auth_kind != 'apikey' OR k.id IS NOT NULL)`,
		userID, connID,
	).Scan(
		&item.ID, &item.UserID, &item.AuthKind, &item.APIKeyID, &item.APIKeyName, &item.APIKeyPrefix,
		&item.Label, &item.UserAgent, &item.LastPathKind, &item.CreatedAt, &item.LastSeenAt,
	)
	if err != nil {
		return ClientConnection{}, err
	}
	nextLabel := *cleanLabel
	if nextLabel == "" {
		nextLabel = DefaultClientConnectionLabel(item.UserAgent, item.LastPathKind)
	}
	if _, err := tx.ExecContext(ctx,
		`UPDATE auth_client_connections SET label=? WHERE user_id=? AND id=?`,
		nextLabel, userID, connID,
	); err != nil {
		return ClientConnection{}, err
	}
	if err := mtx.Commit(); err != nil {
		return ClientConnection{}, err
	}
	item.Label = nextLabel
	return item, nil
}

func (s *Store) DeleteClientConnection(ctx context.Context, userID, connID string) error {
	userID = normalizeUserID(userID)
	connID = strings.TrimSpace(connID)
	if connID == "" {
		return sql.ErrNoRows
	}
	res, err := s.db.ExecContext(ctx, `DELETE FROM auth_client_connections WHERE user_id=? AND id=?`, userID, connID)
	if err != nil {
		return err
	}
	if affected, _ := res.RowsAffected(); affected == 0 {
		return sql.ErrNoRows
	}
	return nil
}
