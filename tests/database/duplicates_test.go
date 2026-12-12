package database_test

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/Dev-Wonjoon/Asterodia/internal/maintenance"
	"github.com/Dev-Wonjoon/Asterodia/internal/media"
)

type duplicateScanResult struct {
	Skipped int
	Groups  []struct {
		Hash  string
		Size  int64
		Files []struct {
			media.DuplicateTarget
			Shared bool
			Albums []string
		}
	}
}

func duplicateScan(t *testing.T, catalog *media.Service, showHidden bool) duplicateScanResult {
	t.Helper()
	data := albumObject(t, catalog.FindDuplicates(t.Context(), showHidden))
	raw, err := json.Marshal(data)
	if err != nil {
		t.Fatal(err)
	}
	var scan duplicateScanResult
	if err = json.Unmarshal(raw, &scan); err != nil {
		t.Fatal(err)
	}
	return scan
}

func TestDuplicateMediaScanAndSafeRemoval(t *testing.T) {
	root := migrationRoot(t)
	db := latestDB(t, filepath.Join(root, "copies.db"))
	catalog := media.NewService(db)
	paths := make([]string, 7)
	write := func(id int, contents string) {
		t.Helper()
		if err := os.WriteFile(paths[id], []byte(contents), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for id := 1; id < len(paths); id++ {
		paths[id] = filepath.Join(root, fmt.Sprintf("copy-%d.mp4", id))
		if id == 2 {
			paths[id] = filepath.Join(root, ".asterodia", "files", strings.Repeat("a", 64), "item-0001", "media.mp4")
			if err := os.MkdirAll(filepath.Dir(paths[id]), 0700); err != nil {
				t.Fatal(err)
			}
		}
		if id == 5 {
			paths[id] = paths[1]
		}
		addModernMedia(t, db, int64(id), fmt.Sprintf("https://example.test/%d", id), fmt.Sprintf("Copy %d", id), paths[id], fmt.Sprint(id))
	}
	execDB(t, db, `INSERT INTO download_queue(id,request_url_id,original_url,mode,state,options_json)
 VALUES('copy-test',2,'https://example.test/2','create','cancelled','{}');
 INSERT INTO download_job_storage(job_id,storage_root,created_at) VALUES('copy-test',?,0)`, root)
	for _, id := range []int{1, 2, 3} {
		write(id, "same contents")
	}
	write(4, "else contents") // Same size, different bytes.
	execDB(t, db, "UPDATE media_file SET storage_kind='unverified_legacy' WHERE id=3")
	album := albumObject(t, catalog.SaveAlbum(t.Context(), media.AlbumRequest{Title: albumTitle("Shared album"), AddFileIDs: []int64{1, 2, 5}}))
	execDB(t, db, "INSERT INTO tag(id,name) VALUES(1,'hidden'); INSERT INTO media_tag(media_id,tag_id) VALUES(3,1)")
	catalog.ConfigureContentFilters(func() media.ContentFilters { return media.ContentFilters{HiddenTags: []string{"hidden"}} })
	visible := duplicateScan(t, catalog, false)
	if len(visible.Groups) != 1 || len(visible.Groups[0].Files) != 2 {
		t.Fatalf("visible scan = %+v", visible)
	}
	scan := duplicateScan(t, catalog, true)
	if len(scan.Groups) != 1 || scan.Skipped != 1 {
		t.Fatalf("scan = %+v", scan)
	}
	group := scan.Groups[0]
	var ids []int64
	for _, file := range group.Files {
		ids = append(ids, file.FileID)
	}
	if !slices.Equal(ids, []int64{1, 2, 3}) || group.Size != 13 || !group.Files[0].Shared || !slices.Equal(group.Files[0].Albums, []string{"Shared album"}) {
		t.Fatalf("group = %+v", group)
	}
	request := media.RemoveDuplicatesRequest{Hash: group.Hash, Keep: group.Files[0].DuplicateTarget, Remove: []media.DuplicateTarget{group.Files[1].DuplicateTarget, group.Files[2].DuplicateTarget}}
	aliasRequest := media.RemoveDuplicatesRequest{Hash: group.Hash, Keep: request.Keep, Remove: []media.DuplicateTarget{{FileID: 5, Revision: 5, StorageKind: "app_managed"}}}
	if result := catalog.RemoveDuplicates(t.Context(), aliasRequest); result.OK || result.Error.Code != "REVISION_CONFLICT" {
		t.Fatalf("alias removal = %+v", result)
	}
	write(3, "else contents")
	conflict := catalog.RemoveDuplicates(t.Context(), request)
	if conflict.OK || conflict.Error.Code != "REVISION_CONFLICT" {
		t.Fatalf("changed copy = %+v", conflict)
	}
	if got := countDB(t, db, "SELECT count(*) FROM media_file"); got != 6 {
		t.Fatalf("registered files after conflict = %d", got)
	}
	if got := countDB(t, db, "SELECT count(*) FROM maintenance_task"); got != 0 {
		t.Fatalf("cleanup tasks after conflict = %d", got)
	}

	write(3, "same contents")
	execDB(t, db, "UPDATE media_file SET storage_kind='app_managed' WHERE id=3")
	if result := catalog.RemoveDuplicates(t.Context(), request); result.OK || result.Error.Code != "REVISION_CONFLICT" {
		t.Fatalf("storage kind change = %+v", result)
	}
	execDB(t, db, "UPDATE media_file SET storage_kind='unverified_legacy' WHERE id=3")
	removed := albumObject(t, catalog.RemoveDuplicates(t.Context(), request))
	if removed["removed"] != 2 {
		t.Fatal(removed)
	}
	if got := countDB(t, db, "SELECT count(*) FROM media_file WHERE id IN (2,3)"); got != 0 {
		t.Fatalf("remaining copies = %d", got)
	}
	if got := countDB(t, db, "SELECT count(*) FROM user_album_file WHERE album_id=?", album["id"]); got != 2 {
		t.Fatalf("remaining album members = %d", got)
	}
	if got := countDB(t, db, `SELECT count(*) FROM maintenance_task t, json_each(t.payload_json,'$.paths') j WHERE t.kind='deletion_cleanup' AND j.value=?`, paths[2]); got != 1 {
		t.Fatalf("cleanup tasks for managed copy = %d", got)
	}
	if got := countDB(t, db, "SELECT count(*) FROM maintenance_task"); got != 1 {
		t.Fatalf("total cleanup tasks = %d", got)
	}
	cleaner := maintenance.NewCleaner(db)
	t.Cleanup(cleaner.Close)
	if err := cleaner.RunOnce(t.Context()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(paths[2]); !os.IsNotExist(err) {
		t.Fatalf("managed copy should be deleted, stat error = %v", err)
	}
	for _, id := range []int{1, 3, 5} {
		if data, err := os.ReadFile(paths[id]); err != nil || string(data) != "same contents" {
			t.Fatalf("preserved copy %d: %q, %v", id, data, err)
		}
	}
	if remaining := duplicateScan(t, catalog, true); len(remaining.Groups) != 0 {
		t.Fatalf("remaining groups = %+v", remaining.Groups)
	}
}
