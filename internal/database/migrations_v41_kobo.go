package database

import (
	"context"
	"database/sql"
)

const koboOfflineCompatDefaultOnMigrationKey = "migration_v41_kobo_offline_compat_default_on"

func ensureKoboV41Migration(db *sql.DB) error {
	ctx := context.Background()
	mtx, err := beginDBTx(ctx, db)
	if err != nil {
		return err
	}
	defer mtx.Rollback()
	tx := mtx.tx

	if err := addColumnIfMissingTx(tx, "kobo_devices", "id_format_version", "INTEGER NOT NULL DEFAULT 1"); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `
CREATE TABLE IF NOT EXISTS kobo_item_aliases (
  alias_id TEXT PRIMARY KEY,
  item_type TEXT NOT NULL CHECK(item_type IN ('comic','upload')),
  item_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(item_type, item_id)
);`); err != nil {
		return err
	}

	var done bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM settings WHERE key=?)`, koboOfflineCompatDefaultOnMigrationKey).Scan(&done); err != nil {
		return err
	}
	if !done {
		now := nowText()
		if err := upsertSetting(ctx, tx, "kobo_offline_compat_enabled", "true", now); err != nil {
			return err
		}
		if err := upsertSetting(ctx, tx, koboOfflineCompatDefaultOnMigrationKey, "1", now); err != nil {
			return err
		}
	}

	return mtx.Commit()
}
