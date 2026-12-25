package database_test

import (
	"path/filepath"
	"testing"

	"github.com/Dev-Wonjoon/Asterodia/internal/media"
)

func TestFileFavoritesAcrossAlbumsAndGalleryPages(t *testing.T) {
	root := migrationRoot(t)
	db := latestDB(t, filepath.Join(root, "favorites.db"))
	addModernMedia(t, db, 1, "https://example.test/one", "first", filepath.Join(root, "1.mp4"), "one")
	addModernMedia(t, db, 2, "https://example.test/two", "second", filepath.Join(root, "2.mp4"), "two")
	execDB(t, db, "UPDATE media_file SET media_id=1, position=1, title='Favorite clip' WHERE id=2; DELETE FROM media WHERE id=2")
	catalog := media.NewService(db)
	ctx := t.Context()
	createAlbum := func(title string) int64 {
		return albumObject(t, catalog.SaveAlbum(ctx, media.AlbumRequest{Title: albumTitle(title), AddFileIDs: []int64{2}}))["id"].(int64)
	}
	first, second := createAlbum("Album A"), createAlbum("Album B")
	edit := func(mediaID, fileID int64, value bool) media.Object {
		revision := countDB(t, db, "SELECT revision FROM media WHERE id=?", mediaID)
		return albumObject(t, catalog.Edit(ctx, media.EditRequest{MediaID: mediaID, ExpectedRevision: revision, FavoriteFileID: fileID, IsFavorite: &value}))
	}
	oldRevision := countDB(t, db, "SELECT revision FROM media WHERE id=?", second)
	if row := edit(first, 2, true); row["isFavorite"] != false {
		t.Fatal("favoriting a file also starred its album", row)
	}
	if countDB(t, db, "SELECT revision FROM media WHERE id=?", second) != oldRevision+1 {
		t.Fatal("linked album revision did not change")
	}
	for _, albumID := range []int64{first, second} {
		result := albumObject(t, catalog.Get(ctx, media.GetRequest{MediaID: albumID}))
		if result["files"].(media.Object)["data"].([]media.Object)[0]["isFavorite"] != true {
			t.Fatal("linked entry did not share favorite state", result)
		}
	}
	edit(first, 0, true)
	setGalleryPin(t, db, second, 2, true)
	hideCollectedFiles := false
	read := func(req media.ListRequest) media.Object {
		req.Gallery, req.FavoritesOnly, req.AlbumCards, req.Details = true, true, true, true
		req.ShowAlbumFiles = &hideCollectedFiles
		return albumObject(t, catalog.List(ctx, req))
	}
	for _, sort := range []string{"", "name", "registered"} {
		page := read(media.ListRequest{Sort: sort, Limit: 1})
		row := page["data"].([]media.Object)[0]
		if page["total"] != int64(2) || page["hasNextPage"] != true || row["galleryFileOffset"] != int64(1) || row["galleryCanCollapse"] != false || row["galleryFile"].(media.Object)["id"] != int64(2) {
			t.Fatal("file favorite did not occupy one independent slot", page)
		}
		next := read(media.ListRequest{Sort: sort, Limit: 1, Offset: 1})
		if next["data"].([]media.Object)[0]["id"] != first || next["hasNextPage"] != false {
			t.Fatal("favorited album did not remain on its own page", next)
		}
	}
	filtered := read(media.ListRequest{GalleryView: "files", Filter: media.Filter{Keyword: "Favorite clip"}})
	if filtered["total"] != int64(1) {
		t.Fatal("file search or file-view filter lost the favorite", filtered)
	}
	albums := read(media.ListRequest{GalleryView: "albums"})
	if albums["total"] != int64(1) || albums["data"].([]media.Object)[0]["id"] != first {
		t.Fatal("album view included a file favorite", albums)
	}
	edit(first, 0, false)
	if page := read(media.ListRequest{}); page["total"] != int64(1) {
		t.Fatal("removing the album star removed the file star", page)
	}
	edit(second, 2, false)
	if page := read(media.ListRequest{}); page["total"] != int64(0) {
		t.Fatal("removed file favorite survived as a pinned entry", page)
	}
	edit(first, 2, true)
	execDB(t, db, "DELETE FROM media_file WHERE id=2")
	if countDB(t, db, "SELECT count(*) FROM file_favorite") != 0 {
		t.Fatal("deleting a file left a stale favorite")
	}
}

func TestImportRemapsFileFavorites(t *testing.T) {
	root := migrationRoot(t)
	target, importer, _ := importer(t, root)
	addModernMedia(t, target, 1, "https://example.test/local", "local", filepath.Join(root, "old.mp4"), "local")
	path := filepath.Join(root, "file-favorites-source.db")
	source := latestDB(t, path)
	addModernMedia(t, source, 1, "https://example.test/favorite", "imported", filepath.Join(root, "new.mp4"), "imported")
	execDB(t, source, "INSERT INTO file_favorite(file_id,created_at) VALUES(1,100)")
	source.Close()
	if _, err := importer.Import(t.Context(), path); err != nil {
		t.Fatal(err)
	}
	if countDB(t, target, "SELECT count(*) FROM file_favorite ff JOIN media_file f ON f.id=ff.file_id WHERE f.file_key='imported' AND f.id<>1") != 1 {
		t.Fatal("import did not remap the file favorite")
	}
	execDB(t, target, "DELETE FROM file_favorite")
	if _, err := importer.Import(t.Context(), path); err != nil {
		t.Fatal(err)
	}
	if countDB(t, target, "SELECT count(*) FROM file_favorite") != 0 {
		t.Fatal("re-import replaced the local favorite choice")
	}
}
