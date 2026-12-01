package database

import (
	"path/filepath"
	"testing"
)

func TestUserDevicesMigrationPreservesExistingData(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "pre-devices.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()

	ctx := t.Context()
	admin, err := s.ClaimAdmin(ctx, "existing-owner", "test-password")
	if err != nil {
		t.Fatal(err)
	}
	collection, err := s.CreateCollection(ctx, "Existing collection", false, nil)
	if err != nil {
		t.Fatal(err)
	}
	var rowID int64
	if err := s.db.QueryRow("SELECT rowid FROM collections WHERE id=?", collection.ID).Scan(&rowID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Exec("DROP TABLE user_devices"); err != nil {
		t.Fatal(err)
	}
	if err := applyMigrations(s.db); err != nil {
		t.Fatal(err)
	}
	devices, err := s.ListUserDevices(ctx, PrimaryAdminUserID, "")
	if err != nil || len(devices) != 0 {
		t.Fatalf("devices after upgrade = %+v, %v", devices, err)
	}
	eink := true
	if _, err := s.RegisterUserDevice(ctx, PrimaryAdminUserID, "existing-device", "Tablet", "Test browser", &eink); err != nil {
		t.Fatal(err)
	}
	if err := applyMigrations(s.db); err != nil {
		t.Fatal(err)
	}
	devices, err = s.ListUserDevices(ctx, PrimaryAdminUserID, "existing-device")
	if err != nil || len(devices) != 1 || !devices[0].IsEink || !devices[0].Current {
		t.Fatalf("devices after reapplying migration = %+v, %v", devices, err)
	}
	user, err := s.UserByID(ctx, PrimaryAdminUserID)
	if err != nil || user.Username != admin.Username || !user.IsAdmin() {
		t.Fatalf("admin after migration = %+v, %v", user, err)
	}
	var after int64
	if err := s.db.QueryRow("SELECT rowid FROM collections WHERE id=?", collection.ID).Scan(&after); err != nil || after != rowID {
		t.Fatalf("collection rowid after migration = %d, %v, want %d", after, err, rowID)
	}
}
