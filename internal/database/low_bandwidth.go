package database

import (
	"context"
	"database/sql"
	"errors"
)

const LowBandwidthPolicyKey = "low_bandwidth_policy"

func NormalizeLowBandwidthPolicy(policy string) string {
	switch policy {
	case "default_on", "force_on":
		return policy
	default:
		return "off"
	}
}

func EffectiveLowBandwidth(policy string, mode *bool) bool {
	if policy == "force_on" {
		return true
	}
	if mode != nil {
		return *mode
	}
	return policy == "default_on"
}

func (s *Store) LowBandwidthPolicy(ctx context.Context) (string, error) {
	policy, err := s.GetSetting(ctx, LowBandwidthPolicyKey)
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return NormalizeLowBandwidthPolicy(policy), err
}

func (s *Store) UserLowBandwidth(ctx context.Context, userID string) (mode *bool, policy string, err error) {
	err = s.db.QueryRowContext(ctx, `
SELECT low_bandwidth_mode, coalesce((SELECT value FROM settings WHERE key=?), 'off')
FROM users WHERE id=?`, LowBandwidthPolicyKey, userID).Scan(&mode, &policy)
	return mode, NormalizeLowBandwidthPolicy(policy), err
}
