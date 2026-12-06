package database

import (
	"context"
	"database/sql"
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

var (
	ErrInvalidDeviceID    = errors.New("invalid device ID")
	ErrInvalidDeviceLabel = errors.New("device label exceeds 120 characters")
	deviceIDPattern       = regexp.MustCompile(`^[A-Za-z0-9._-]{4,64}$`)
)

type DeviceProfile struct {
	DeviceID string `json:"deviceId"`
	Label    string `json:"label"`
	IsEink   bool   `json:"isEink"`
}

type UserDevice struct {
	DeviceProfile
	UserAgent  string `json:"userAgent"`
	LastSeenAt int64  `json:"lastSeenAt"`
	Current    bool   `json:"current"`
}

func NormalizeDeviceID(raw string) string {
	id := strings.TrimSpace(raw)
	if !deviceIDPattern.MatchString(id) {
		return ""
	}
	return id
}

func normalizeDeviceLabel(label *string) (*string, error) {
	if label == nil {
		return nil, nil
	}
	trimmed := strings.TrimSpace(*label)
	if utf8.RuneCountInString(trimmed) > 120 {
		return nil, ErrInvalidDeviceLabel
	}
	return &trimmed, nil
}

func (s *Store) UserDeviceProfile(ctx context.Context, userID, deviceID string) (*DeviceProfile, error) {
	if deviceID == "" {
		return nil, nil
	}
	profile := DeviceProfile{DeviceID: deviceID}
	err := s.db.QueryRowContext(ctx, `SELECT label,is_eink FROM user_devices WHERE user_id=? AND device_id=?`,
		userID, deviceID).Scan(&profile.Label, &profile.IsEink)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return &profile, err
}

func (s *Store) ListUserDevices(ctx context.Context, userID, currentID string) ([]UserDevice, error) {
	rows, err := s.db.QueryContext(ctx, `
SELECT device_id,label,is_eink,user_agent,last_seen_at FROM user_devices
WHERE user_id=? ORDER BY last_seen_at DESC, device_id`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	devices := make([]UserDevice, 0)
	for rows.Next() {
		var device UserDevice
		if err := rows.Scan(&device.DeviceID, &device.Label, &device.IsEink, &device.UserAgent, &device.LastSeenAt); err != nil {
			return nil, err
		}
		device.Current = device.DeviceID == currentID
		devices = append(devices, device)
	}
	return devices, rows.Err()
}

func (s *Store) RegisterUserDevice(ctx context.Context, userID, deviceID, label, userAgent string, isEink *bool) (UserDevice, error) {
	deviceID = NormalizeDeviceID(deviceID)
	if deviceID == "" {
		return UserDevice{}, ErrInvalidDeviceID
	}
	cleanLabel, err := normalizeDeviceLabel(&label)
	if err != nil {
		return UserDevice{}, err
	}
	now := time.Now().Unix()
	device := UserDevice{DeviceProfile: DeviceProfile{DeviceID: deviceID}, Current: true}
	err = s.db.QueryRowContext(ctx, `
INSERT INTO user_devices(user_id,device_id,label,is_eink,user_agent,last_seen_at,created_at,updated_at)
VALUES(?,?,?,coalesce(?,0),?,?,?,?)
ON CONFLICT(user_id,device_id) DO UPDATE SET
  label=coalesce(nullif(excluded.label,''),user_devices.label),
  is_eink=coalesce(?,user_devices.is_eink),
  user_agent=excluded.user_agent,
  last_seen_at=excluded.last_seen_at,
  updated_at=excluded.updated_at
RETURNING label,is_eink,user_agent,last_seen_at`,
		userID, deviceID, *cleanLabel, isEink, userAgent, now, now, now, isEink).
		Scan(&device.Label, &device.IsEink, &device.UserAgent, &device.LastSeenAt)
	return device, err
}

func (s *Store) UpdateUserDevice(ctx context.Context, userID, deviceID string, label *string, isEink *bool) (UserDevice, error) {
	deviceID = NormalizeDeviceID(deviceID)
	if deviceID == "" {
		return UserDevice{}, ErrInvalidDeviceID
	}
	label, err := normalizeDeviceLabel(label)
	if err != nil {
		return UserDevice{}, err
	}
	device := UserDevice{DeviceProfile: DeviceProfile{DeviceID: deviceID}}
	err = s.db.QueryRowContext(ctx, `
UPDATE user_devices SET label=coalesce(?,label), is_eink=coalesce(?,is_eink), updated_at=?
WHERE user_id=? AND device_id=? RETURNING label,is_eink,user_agent,last_seen_at`,
		label, isEink, time.Now().Unix(), userID, deviceID).
		Scan(&device.Label, &device.IsEink, &device.UserAgent, &device.LastSeenAt)
	return device, err
}

func (s *Store) DeleteUserDevice(ctx context.Context, userID, deviceID string) error {
	deviceID = NormalizeDeviceID(deviceID)
	if deviceID == "" {
		return ErrInvalidDeviceID
	}
	mtx, err := s.beginTx(ctx)
	if err != nil {
		return err
	}
	defer mtx.Rollback()
	tx := mtx.tx

	result, err := tx.ExecContext(ctx, `DELETE FROM user_devices WHERE user_id=? AND device_id=?`, userID, deviceID)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return sql.ErrNoRows
	}
	if _, err := tx.ExecContext(ctx, `UPDATE auth_sessions SET device_id='' WHERE user_id=? AND device_id=?`, userID, deviceID); err != nil {
		return err
	}
	return mtx.Commit()
}
