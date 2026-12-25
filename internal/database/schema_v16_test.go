package database

import (
	"context"
	"path/filepath"
	"testing"
)

func TestV15MigrationRetainsClassificationsAndBacksUpBeforeDateCache(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "v15.db")
	db, err := connectFile(path, "rwc")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, schemaV15SQL+";PRAGMA user_version=15;INSERT INTO platform(name) VALUES('Manual platform');"); err != nil {
		t.Fatal(err)
	}
	db.Close()
	db, err = Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var version, count int
	db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version)
	db.QueryRowContext(ctx, "SELECT count(*) FROM platform WHERE name='Manual platform'").Scan(&count)
	if version != schemaVersion || count != 1 {
		t.Fatal(version, count)
	}
	var backupPath string
	if err = db.QueryRowContext(ctx, "SELECT backup_path FROM migration_run WHERE target_version=?", schemaVersion).Scan(&backupPath); err != nil {
		t.Fatal(err)
	}
	backup, err := connectFile(backupPath, "ro")
	if err != nil {
		t.Fatal(err)
	}
	defer backup.Close()
	if err = backup.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version); err != nil || version != 15 {
		t.Fatal("backup was not v15", version, err)
	}
}

func TestV16MigrationRetainsMediaFavorites(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "v16.db")
	db, err := connectFile(path, "rwc")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, schemaV16SQL+`
PRAGMA user_version=16;
INSERT INTO download_urls(id,url,normalized_url,normalization_version,created_at) VALUES(1,'https://example.test/v16','https://example.test/v16',1,100);
INSERT INTO media(id,source_kind,request_url_id,created_at,updated_at) VALUES(1,'download',1,100,100);
INSERT INTO favorite(media_id,created_at) VALUES(1,100);`); err != nil {
		db.Close()
		t.Fatal(err)
	}
	db.Close()
	db, err = Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var albums, files int
	if err = db.QueryRowContext(ctx, "SELECT (SELECT count(*) FROM favorite WHERE media_id=1),(SELECT count(*) FROM file_favorite)").Scan(&albums, &files); err != nil || albums != 1 || files != 0 {
		t.Fatalf("migration changed existing favorites: albums=%d files=%d err=%v", albums, files, err)
	}
}
