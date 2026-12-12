package media

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"slices"
	"sort"

	"github.com/Dev-Wonjoon/Asterodia/internal/api"
)

type DuplicateTarget struct {
	FileID      int64  `json:"fileId"`
	Revision    int64  `json:"revision"`
	StorageKind string `json:"storageKind"`
}

type RemoveDuplicatesRequest struct {
	Hash   string            `json:"hash"`
	Keep   DuplicateTarget   `json:"keep"`
	Remove []DuplicateTarget `json:"remove"`
}

type duplicateFile struct {
	DuplicateTarget
	MediaID     int64    `json:"mediaId"`
	Path        string   `json:"path"`
	Title       string   `json:"title"`
	PreviewPath string   `json:"previewPath"`
	Albums      []string `json:"albums"`
	Shared      bool     `json:"shared"`
	info        os.FileInfo
}

type duplicateGroup struct {
	Hash  string           `json:"hash"`
	Size  int64            `json:"size"`
	Files []*duplicateFile `json:"files"`
}

func duplicateFiles(ctx context.Context, q queryer, prefix, where, albumWhere string, args ...any) ([]*duplicateFile, error) {
	rows, err := q.QueryContext(ctx, prefix+`SELECT f.id,f.media_id,m.revision,f.filepath,
 coalesce(nullif(f.title,''),nullif(f.relative_path,''),f.file_key),f.storage_kind,
 coalesce(f.thumbnail_path,f.preview_path,CASE WHEN f.kind='image' THEN f.filepath END,''),
 (SELECT json_group_array(title) FROM (SELECT DISTINCT `+albumTitleSQL+` AS title
 FROM user_album_file a JOIN media m ON m.id=a.album_id WHERE a.file_id=f.id`+albumWhere+` ORDER BY title))
 FROM media_file f JOIN media m ON m.id=f.media_id WHERE `+where+` ORDER BY f.id`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var files []*duplicateFile
	for rows.Next() {
		file := new(duplicateFile)
		var albums string
		if err = rows.Scan(&file.FileID, &file.MediaID, &file.Revision, &file.Path, &file.Title, &file.StorageKind, &file.PreviewPath, &albums); err != nil {
			return nil, err
		}
		if err = json.Unmarshal([]byte(albums), &file.Albums); err != nil {
			return nil, err
		}
		files = append(files, file)
	}
	return files, rows.Err()
}

func duplicateFileInfo(path string) (os.FileInfo, error) {
	if !filepath.IsAbs(path) {
		return nil, domainError("FILE_NOT_FOUND")
	}
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, domainError("FILE_NOT_FOUND")
	}
	return info, nil
}

func sameDuplicateSnapshot(first, second os.FileInfo) bool {
	return os.SameFile(first, second) && first.Size() == second.Size() && first.ModTime().Equal(second.ModTime())
}

func duplicateDigest(ctx context.Context, path string, expected os.FileInfo) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !sameDuplicateSnapshot(expected, info) {
		return "", domainError("REVISION_CONFLICT")
	}
	hash := sha256.New()
	buffer := make([]byte, 128*1024)
	for {
		if err = ctx.Err(); err != nil {
			return "", err
		}
		n, readErr := f.Read(buffer)
		_, _ = hash.Write(buffer[:n])
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return "", readErr
		}
	}
	info, err = duplicateFileInfo(path)
	if err != nil || !sameDuplicateSnapshot(expected, info) {
		return "", domainError("REVISION_CONFLICT")
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

func (s *Service) FindDuplicates(ctx context.Context, showHidden bool) api.Result {
	filter := s.visibleFilter(Filter{ShowHidden: showHidden})
	prefix, where, albumWhere := "", "1=1", ""
	var args []any
	if len(filter.hiddenPlatforms)+len(filter.hiddenTags) > 0 {
		visible, params, err := filterSQL(ListRequest{Filter: filter})
		if err != nil {
			return failure(err)
		}
		prefix = "WITH visible AS (SELECT m.id FROM media m WHERE " + visible + ") "
		where = "(f.media_id IN visible OR EXISTS(SELECT 1 FROM user_album_file a WHERE a.file_id=f.id AND a.album_id IN visible))"
		albumWhere = " AND m.id IN visible"
		args = params
	}
	files, err := duplicateFiles(ctx, s.db, prefix, where, albumWhere, args...)
	if err != nil {
		return failure(err)
	}
	bySize := map[int64][]*duplicateFile{}
	skipped := 0
	for _, file := range files {
		if err = ctx.Err(); err != nil {
			return failure(err)
		}
		file.info, err = duplicateFileInfo(file.Path)
		if err != nil {
			skipped++
			continue
		}
		size := file.info.Size()
		bySize[size] = append(bySize[size], file)
	}
	groups := []duplicateGroup{}
	for size, candidates := range bySize {
		if len(candidates) < 2 {
			continue
		}
		byHash := map[string][]*duplicateFile{}
		for _, file := range candidates {
			hash, err := duplicateDigest(ctx, file.Path, file.info)
			if ctx.Err() != nil {
				return failure(ctx.Err())
			}
			if err != nil {
				skipped++
				continue
			}
			copies := byHash[hash]
			alias := slices.IndexFunc(copies, func(other *duplicateFile) bool { return os.SameFile(other.info, file.info) })
			if alias >= 0 {
				other := copies[alias]
				other.Shared = true
				other.Albums = append(other.Albums, file.Albums...)
				sort.Strings(other.Albums)
				other.Albums = slices.Compact(other.Albums)
				continue
			}
			byHash[hash] = append(copies, file)
		}
		for hash, copies := range byHash {
			if len(copies) > 1 {
				groups = append(groups, duplicateGroup{Hash: hash, Size: size, Files: copies})
			}
		}
	}
	sort.Slice(groups, func(i, j int) bool {
		if groups[i].Size != groups[j].Size {
			return groups[i].Size > groups[j].Size
		}
		return groups[i].Files[0].FileID < groups[j].Files[0].FileID
	})
	return api.Success(Object{"groups": groups, "skipped": skipped})
}

// RemoveDuplicates rechecks the retained file and every selected copy before
// applying the normal library removal policy in one transaction.
func (s *Service) RemoveDuplicates(ctx context.Context, req RemoveDuplicatesRequest) api.Result {
	leave, allowed := s.UpdateGate.Enter()
	if !allowed {
		return api.Failure("UPDATE_RESTARTING", api.UpdateBlocked)
	}
	defer leave()
	if len(req.Remove) < 1 || len(req.Remove) > 200 || len(req.Hash) != sha256.Size*2 {
		return failure(domainError("INVALID_ARGUMENT"))
	}
	targets := append([]DuplicateTarget{req.Keep}, req.Remove...)
	ids := make([]int64, 0, len(targets))
	seen := map[int64]bool{}
	for _, target := range targets {
		if target.FileID <= 0 || target.Revision < 0 || seen[target.FileID] {
			return failure(domainError("INVALID_ARGUMENT"))
		}
		seen[target.FileID] = true
		ids = append(ids, target.FileID)
	}
	raw, _ := json.Marshal(ids)
	const selected = "f.id IN (SELECT value FROM json_each(?))"
	files, err := duplicateFiles(ctx, s.db, "", selected, "", string(raw))
	if err != nil {
		return failure(err)
	}
	byID := make(map[int64]*duplicateFile, len(files))
	for _, file := range files {
		byID[file.FileID] = file
	}
	verified := []*duplicateFile{}
	for _, target := range targets {
		file := byID[target.FileID]
		if file == nil || file.Revision != target.Revision || file.StorageKind != target.StorageKind {
			return failure(domainError("REVISION_CONFLICT"))
		}
		file.info, err = duplicateFileInfo(file.Path)
		if err != nil || slices.ContainsFunc(verified, func(other *duplicateFile) bool { return os.SameFile(other.info, file.info) }) {
			return failure(domainError("REVISION_CONFLICT"))
		}
		hash, err := duplicateDigest(ctx, file.Path, file.info)
		if err != nil || hash != req.Hash {
			return failure(domainError("REVISION_CONFLICT"))
		}
		verified = append(verified, file)
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return failure(err)
	}
	defer tx.Rollback()
	if err = checkWrite(ctx, tx, byID[req.Keep.FileID].MediaID, req.Keep.Revision); err != nil {
		return failure(err)
	}
	requests := map[int64]*UnregisterRequest{}
	for _, file := range verified {
		var path, storageKind string
		var mediaID, revision int64
		var shared bool
		err = tx.QueryRowContext(ctx, `SELECT f.filepath,f.storage_kind,f.media_id,m.revision,EXISTS(SELECT 1 FROM media_file other WHERE other.id<>f.id
 AND (other.filepath=f.filepath COLLATE NOCASE OR (f.canonical_path_key IS NOT NULL AND other.canonical_path_key=f.canonical_path_key)))
 FROM media_file f JOIN media m ON m.id=f.media_id WHERE f.id=?`, file.FileID).Scan(&path, &storageKind, &mediaID, &revision, &shared)
		if err != nil {
			return failure(err)
		}
		info, err := duplicateFileInfo(path)
		if err != nil || !sameDuplicateSnapshot(file.info, info) || file.Path != path || file.MediaID != mediaID || file.Revision != revision || file.StorageKind != storageKind {
			return failure(domainError("REVISION_CONFLICT"))
		}
		if file.FileID == req.Keep.FileID {
			continue
		}
		if shared {
			return failure(domainError("REVISION_CONFLICT"))
		}
		request := requests[mediaID]
		if request == nil {
			request = &UnregisterRequest{MediaID: mediaID, ExpectedRevision: revision}
			requests[mediaID] = request
		}
		request.FileIDs = append(request.FileIDs, file.FileID)
	}
	for _, request := range requests {
		if result := unregisterInTx(ctx, tx, *request, false); !result.OK {
			return result
		}
	}
	if err = tx.Commit(); err != nil {
		return failure(err)
	}
	return api.Success(Object{"removed": len(req.Remove)})
}
