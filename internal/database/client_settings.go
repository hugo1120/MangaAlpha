package database

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
)

var ErrClientSettingTooLarge = errors.New("client setting value is too long")

type ClientSetting struct {
	Key                  string
	Value                string
	AllowUnauthenticated bool
	UpdatedAt            string
}

func (s *Store) ClientSettings(ctx context.Context) (map[string]ClientSetting, error) {
	userID := UserIDFromContext(ctx)
	rows, err := s.db.QueryContext(ctx, `
SELECT key,value,allow_unauthenticated,updated_at
FROM client_settings WHERE user_id=? ORDER BY key`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := map[string]ClientSetting{}
	for rows.Next() {
		var item ClientSetting
		var allowUnauthenticated int
		if err := rows.Scan(
			&item.Key, &item.Value, &allowUnauthenticated, &item.UpdatedAt,
		); err != nil {
			return nil, err
		}
		item.AllowUnauthenticated = allowUnauthenticated != 0
		out[item.Key] = item
	}
	return out, rows.Err()
}

func (s *Store) UpsertClientSetting(
	ctx context.Context,
	key, value string,
	allowUnauthenticated bool,
) error {
	userID := UserIDFromContext(ctx)
	allowValue := 0
	if allowUnauthenticated {
		allowValue = 1
	}
	_, err := s.db.ExecContext(ctx, `
INSERT INTO client_settings(user_id,key,value,allow_unauthenticated,updated_at)
VALUES(?,?,?,?,?)
ON CONFLICT(user_id,key) DO UPDATE SET
 value=excluded.value,
 allow_unauthenticated=excluded.allow_unauthenticated,
 updated_at=excluded.updated_at`,
		userID, key, value, allowValue, nowText())
	return err
}

func (s *Store) DeleteClientSetting(ctx context.Context, key string) error {
	userID := UserIDFromContext(ctx)
	_, err := s.db.ExecContext(ctx, `DELETE FROM client_settings WHERE user_id=? AND key=?`, userID, key)
	return err
}

// MergeReaderClientSetting applies a field patch against the latest user value
// in the same write transaction. A nil value removes the corresponding field.
func (s *Store) MergeReaderClientSetting(ctx context.Context, key string, changes map[string]*string, maxBytes int) error {
	mtx, err := s.beginTx(ctx)
	if err != nil {
		return err
	}
	defer mtx.Rollback()
	tx := mtx.tx
	userID := UserIDFromContext(ctx)
	var previous string
	err = tx.QueryRowContext(ctx, "SELECT value FROM client_settings WHERE user_id=? AND key=?", userID, key).Scan(&previous)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	var meta map[string]string
	if json.Unmarshal([]byte(previous), &meta) != nil || meta == nil {
		meta = make(map[string]string)
	}
	for field, value := range changes {
		if value == nil {
			delete(meta, field)
		} else {
			meta[field] = *value
		}
	}
	raw, err := json.Marshal(meta)
	if err != nil {
		return err
	}
	if len(raw) > maxBytes {
		return ErrClientSettingTooLarge
	}
	if _, err := tx.ExecContext(ctx, `
INSERT INTO client_settings(user_id,key,value,allow_unauthenticated,updated_at) VALUES(?,?,?,0,?)
ON CONFLICT(user_id,key) DO UPDATE SET value=excluded.value,allow_unauthenticated=0,updated_at=excluded.updated_at`,
		userID, key, string(raw), nowText()); err != nil {
		return err
	}
	return mtx.Commit()
}

func (s *Store) ClientSettingValue(ctx context.Context, key string) (string, bool, error) {
	userID := UserIDFromContext(ctx)
	var value string
	err := s.db.QueryRowContext(ctx,
		`SELECT value FROM client_settings WHERE user_id=? AND key=?`, userID, key).Scan(&value)
	if err != nil {
		if err == sql.ErrNoRows {
			return "", false, nil
		}
		return "", false, err
	}
	return value, true, nil
}
