package database_test

import (
	"fmt"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/Dev-Wonjoon/Asterodia/internal/media"
)

func galleryRefreshFixture(t *testing.T, count int) *media.Service {
	t.Helper()
	root := migrationRoot(t)
	db := latestDB(t, filepath.Join(root, "gallery-refresh.db"))
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	for id := 1; id <= count; id++ {
		if _, err = tx.Exec("INSERT INTO media(id,source_kind,source_title,created_at) VALUES(?,'legacy',?,?)", id, fmt.Sprintf("album %05d", id), id); err != nil {
			t.Fatal(err)
		}
	}
	if _, err = tx.Exec("INSERT INTO media_file(media_id,file_key,storage_kind,filepath,kind,position,created_at) SELECT id,CAST(id AS TEXT),'unverified_legacy',? || id || '.png','image',0,0 FROM media", filepath.Join(root, "photo-")); err != nil {
		t.Fatal(err)
	}
	for index := 1; index <= 32; index++ {
		if _, err = tx.Exec("INSERT INTO media_file(media_id,file_key,storage_kind,filepath,kind,position,title,created_at) VALUES(?,?,'unverified_legacy',?,'image',?,?,0)", count/2, fmt.Sprintf("extra-%d", index), filepath.Join(root, fmt.Sprintf("extra-%d.png", index)), index, fmt.Sprintf("file %02d", index)); err != nil {
			t.Fatal(err)
		}
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	execDB(t, db, "INSERT INTO gallery_pin(media_id,created_at) VALUES(?,10)", count)
	execDB(t, db, "INSERT INTO gallery_pin(file_id,created_at) VALUES(2,20)")
	return media.NewService(db)
}

func TestGalleryRefreshMatchesPagedOrderMetadataAndOffsets(t *testing.T) {
	catalog := galleryRefreshFixture(t, 120)
	for _, sort := range []string{"", "name", "registered", "fileCreated", "platform", "tag"} {
		for _, offset := range []int{0, 24} {
			request := media.ListRequest{Gallery: true, AlbumCards: true, ExpandedMediaIDs: []int64{60}, Limit: 24, Sort: sort, Details: true, Offset: offset, RefreshCount: 72}
			batch := albumObject(t, catalog.List(t.Context(), request))
			request.RefreshCount = 0
			var expected []media.Object
			var last media.Object
			for end := offset + 72; request.Offset < end; request.Offset += request.Limit {
				last = albumObject(t, catalog.List(t.Context(), request))
				expected = append(expected, last["data"].([]media.Object)...)
			}
			if !reflect.DeepEqual(batch["data"], expected) || batch["total"] != last["total"] || batch["hasNextPage"] != last["hasNextPage"] || batch["offset"] != offset {
				t.Fatalf("refresh changed %q ordering, metadata or paging at %d", sort, offset)
			}
		}
	}
	// A large refresh also works after collapsing back to ordinary album cards.
	page := albumObject(t, catalog.List(t.Context(), media.ListRequest{Gallery: true, AlbumCards: true, Limit: 24, RefreshCount: 10000}))
	if len(page["data"].([]media.Object)) != int(page["total"].(int64)) || page["hasNextPage"] != false {
		t.Fatal("collapsed refresh truncated its range", page)
	}
}

func TestGalleryRefreshPerformance(t *testing.T) {
	catalog := galleryRefreshFixture(t, 3000)
	request := media.ListRequest{Gallery: true, AlbumCards: true, ExpandedMediaIDs: []int64{1500}, Limit: 24, RefreshCount: 2400}
	start := time.Now()
	batch := albumObject(t, catalog.List(t.Context(), request))
	batched := time.Since(start)
	request.RefreshCount = 0
	start = time.Now()
	var expected []media.Object
	for request.Offset = 0; request.Offset < 2400; request.Offset += 24 {
		page := albumObject(t, catalog.List(t.Context(), request))
		expected = append(expected, page["data"].([]media.Object)...)
	}
	paged := time.Since(start)
	if !reflect.DeepEqual(batch["data"], expected) {
		t.Fatal("snapshot and paged refresh disagree")
	}
	t.Logf("2,400 loaded cards: batched=%s (1 request), paged=%s (100 requests)", batched, paged)
}
