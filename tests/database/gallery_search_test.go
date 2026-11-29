package database_test

import (
	"fmt"
	"path/filepath"
	"testing"

	"github.com/Dev-Wonjoon/Asterodia/internal/media"
)

func TestExpandedGallerySearchFiltersFilesBeforePagingAndSorting(t *testing.T) {
	for _, indexed := range []bool{false, true} {
		for _, pinned := range []bool{false, true} {
			t.Run(fmt.Sprintf("indexed=%t/pinned=%t", indexed, pinned), func(t *testing.T) {
				root := migrationRoot(t)
				db := latestDB(t, filepath.Join(root, "expanded-search.db"))
				catalog := media.NewService(db)
				addModernMedia(t, db, 1, "https://example.test/mixed", "사과 모음", filepath.Join(root, "first.mp4"), "first")
				execDB(t, db, `UPDATE media_file SET title='다른 영상',relative_path='other.mp4' WHERE id=1;
INSERT INTO media_file(id,media_id,file_key,storage_kind,filepath,title,relative_path,kind,position,created_at)VALUES
(2,1,'match-one','unverified_legacy','match-one.mp4','사과 첫 영상','match-one.mp4','video',1,1001),
(3,1,'other-two','unverified_legacy','other-two.mp4','다른 가수 영상','other-two.mp4','video',2,1002),
(4,1,'match-two','unverified_legacy','match-two.mp4','사과 둘째 영상','match-two.mp4','video',3,1003)`)
				if pinned {
					setGalleryPin(t, db, 1, 2, true)
					setGalleryPin(t, db, 1, 3, true)
				}
				if indexed {
					for {
						work, err := catalog.RefreshSearchIndex(t.Context(), 128)
						if err != nil {
							t.Fatal(err)
						}
						if !work {
							break
						}
					}
				}
				for _, sort := range []string{"", "name"} {
					req := media.ListRequest{Gallery: true, AlbumCards: true, Filter: media.Filter{Keyword: "모음"}, Sort: sort}
					collapsed := albumObject(t, catalog.List(t.Context(), req))
					rows := collapsed["data"].([]media.Object)
					if collapsed["total"] != int64(1) || len(rows) != 1 || rows[0]["galleryFile"] != nil {
						t.Fatal("album title search changed when another file was pinned", collapsed)
					}
					req.ExpandedMediaIDs = []int64{1}
					empty := albumObject(t, catalog.List(t.Context(), req))
					if empty["total"] != int64(0) || len(empty["data"].([]media.Object)) != 0 || empty["hasNextPage"] != false {
						t.Fatal("album title leaked into expanded filenames", empty)
					}
				}
				for _, view := range []string{"all", "files"} {
					for _, sort := range []string{"", "name", "registered", "fileCreated", "platform", "tag"} {
						for _, descending := range []bool{false, true} {
							seen := map[int64]bool{}
							for offset := 0; offset < 2; offset++ {
								req := media.ListRequest{Gallery: true, AlbumCards: true, GalleryView: view, ExpandedMediaIDs: []int64{1}, Filter: media.Filter{Keyword: "사과"}, Sort: sort, Descending: descending, Limit: 1, Offset: offset}
								page := albumObject(t, catalog.List(t.Context(), req))
								rows := page["data"].([]media.Object)
								if page["total"] != int64(2) || len(rows) != 1 || page["hasNextPage"] != (offset == 0) {
									t.Fatalf("view=%s sort=%s descending=%t offset=%d: %v", view, sort, descending, offset, page)
								}
								file, ok := rows[0]["galleryFile"].(media.Object)
								if !ok {
									t.Fatal("expanded search returned a whole album", rows[0])
								}
								id := file["id"].(int64)
								if (id != 2 && id != 4) || seen[id] {
									t.Fatal("unrelated or duplicate source returned", file)
								}
								seen[id] = true
								if fmt.Sprint(rows[0]["galleryFileOffset"]) != fmt.Sprint(map[int64]int{2: 1, 4: 3}[id]) {
									t.Fatal("viewer position changed to filtered offset", rows[0])
								}
								if pinned && offset == 0 && (id != 2 || rows[0]["isPinned"] != true) {
									t.Fatal("matching pin lost its global slot", rows[0])
								}
							}
							if !seen[2] || !seen[4] {
								t.Fatal("matching sources missing", seen)
							}
						}
					}
				}
				album := albumObject(t, catalog.SaveAlbum(t.Context(), media.AlbumRequest{Title: albumTitle("사과 즐겨찾는 앨범"), AddFileIDs: []int64{1, 2, 3, 4}}))
				albumID := album["id"].(int64)
				execDB(t, db, "INSERT INTO favorite(media_id,created_at)VALUES(?,0)", albumID)
				if indexed {
					for {
						work, err := catalog.RefreshSearchIndex(t.Context(), 128)
						if err != nil {
							t.Fatal(err)
						}
						if !work {
							break
						}
					}
				}
				show := false
				for _, view := range []string{"all", "albums"} {
					for _, sort := range []string{"", "name"} {
						page := albumObject(t, catalog.List(t.Context(), media.ListRequest{Gallery: true, AlbumCards: true, FavoritesOnly: true, GalleryView: view, ShowAlbumFiles: &show, ExpandedMediaIDs: []int64{albumID}, Filter: media.Filter{Keyword: "사과"}, Sort: sort, Limit: 100}))
						rows := page["data"].([]media.Object)
						if page["total"] != int64(2) || len(rows) != 2 {
							t.Fatal("linked album search included unrelated members", page)
						}
						for _, row := range rows {
							file := row["galleryFile"].(media.Object)
							if row["id"] != albumID || (file["id"] != int64(2) && file["id"] != int64(4)) {
								t.Fatal("linked result lost its source context or filter", row)
							}
						}
					}
				}
			})
		}
	}
}
