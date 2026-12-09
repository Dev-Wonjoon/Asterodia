package thumbnail

import (
	"context"
	"database/sql"
	"encoding/json"
	"mime"
	"net/http"
	"time"
)

const PriorityPath = "/api/thumbnails/priority"

const (
	backgroundPriority = 0
	newFilePriority    = 1
	retryPriority      = 3
	priorityBurst      = 3
	visiblePriorityTTL = 2 * time.Minute
	maxVisibleFiles    = 32
)

type thumbnailQueueWriter interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}

func enqueueThumbnail(ctx context.Context, q thumbnailQueueWriter, req Request, priority int, visibleUntil int64, retryFailed bool) error {
	if priority > backgroundPriority || visibleUntil > 0 {
		result, err := q.ExecContext(ctx, `UPDATE maintenance_task SET payload_json=json_set(payload_json,
			'$.priority',max(coalesce(json_extract(payload_json,'$.priority'),0),?),
			'$.visibleUntil',max(coalesce(json_extract(payload_json,'$.visibleUntil'),0),?))
		WHERE kind='preview_generation' AND state='pending'
		  AND json_extract(payload_json,'$.fileId')=? AND json_extract(payload_json,'$.mediaId')=?
		  AND (coalesce(json_extract(payload_json,'$.priority'),0)<?
		    OR coalesce(json_extract(payload_json,'$.visibleUntil'),0)<?)`,
			priority, visibleUntil, req.FileID, req.MediaID, priority, visibleUntil-int64((15*time.Second)/time.Millisecond))
		if err != nil {
			return err
		}
		if changed, err := result.RowsAffected(); err != nil || changed > 0 {
			return err
		}
	}
	payload, _ := json.Marshal(req)
	now := time.Now().UnixMilli()
	_, err := q.ExecContext(ctx, `INSERT INTO maintenance_task(id,kind,state,owner_kind,payload_json,created_at,updated_at)
	SELECT lower(hex(randomblob(16))),'preview_generation','pending','system',
		json_set(?,'$.priority',?,'$.visibleUntil',?),?,?
	WHERE NOT EXISTS(SELECT 1 FROM maintenance_task WHERE kind='preview_generation'
		AND state IN ('pending','running')
		AND json_extract(payload_json,'$.fileId')=? AND json_extract(payload_json,'$.mediaId')=?)
		AND (? OR NOT EXISTS(SELECT 1 FROM maintenance_task WHERE kind='preview_generation'
			AND state='failed' AND json_extract(payload_json,'$.fileId')=? AND json_extract(payload_json,'$.mediaId')=?))`,
		string(payload), priority, visibleUntil, now, now, req.FileID, req.MediaID, retryFailed, req.FileID, req.MediaID)
	return err
}

func (s *Service) claimThumbnail(ctx context.Context, backgroundTurn bool) (id, payload string, createdAt int64, err error) {
	now := time.Now().UnixMilli()
	err = s.db.QueryRowContext(ctx, `WITH candidates AS (
		SELECT rowid,created_at,CASE
			WHEN json_extract(payload_json,'$.priority')=3 THEN 3
			WHEN json_extract(payload_json,'$.visibleUntil')>? THEN 2
			WHEN json_extract(payload_json,'$.priority')=1 THEN 1 ELSE 0 END AS priority
		FROM maintenance_task WHERE kind='preview_generation' AND state='pending'
	)
	UPDATE maintenance_task SET state='running',try_count=try_count+1,updated_at=?
	WHERE rowid=(SELECT rowid FROM candidates
		ORDER BY (? AND priority=0) DESC,priority DESC,created_at,rowid LIMIT 1)
	RETURNING id,payload_json,created_at`, now, now, backgroundTurn).Scan(&id, &payload, &createdAt)
	return
}

type visibleThumbnailStatus struct {
	Pending []int64               `json:"pending"`
	Ready   []int64               `json:"ready"`
	Covers  []readyThumbnailCover `json:"covers"`
}

type readyThumbnailCover struct {
	MediaID int64 `json:"mediaId"`
	FileID  int64 `json:"fileId"`
}

func (s *Service) prioritizeVisible(ctx context.Context, ids, mediaIDs []int64) (visibleThumbnailStatus, error) {
	status := visibleThumbnailStatus{Pending: []int64{}, Ready: []int64{}, Covers: []readyThumbnailCover{}}
	raw, _ := json.Marshal(ids)
	albums, _ := json.Marshal(mediaIDs)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return status, context.Canceled
	}
	rows, err := s.db.QueryContext(ctx, `WITH targets(file_id,album_id) AS (
		SELECT value,NULL FROM json_each(?)
		UNION ALL SELECT coalesce((SELECT cover_file_id FROM user_album WHERE media_id=m.id),m.cover_file_id,
			(SELECT id FROM media_file WHERE media_id=m.id ORDER BY position,id LIMIT 1),
			(SELECT file_id FROM user_album_file WHERE album_id=m.id ORDER BY position,file_id LIMIT 1)),m.id
		FROM media m WHERE m.id IN (SELECT value FROM json_each(?)))
	SELECT f.id,f.media_id,f.kind,f.filepath,f.thumbnail_path,t.album_id
	FROM targets t JOIN media_file f ON f.id=t.file_id`, string(raw), string(albums))
	if err != nil {
		return status, err
	}
	var missing []Request
	seen := make(map[int64]bool)
	for rows.Next() {
		var req Request
		var kind, source string
		var thumb *string
		var albumID sql.NullInt64
		if err = rows.Scan(&req.FileID, &req.MediaID, &kind, &source, &thumb, &albumID); err != nil {
			rows.Close()
			return status, err
		}
		ready := thumbnailExists(thumb)
		if ready && albumID.Valid {
			status.Covers = append(status.Covers, readyThumbnailCover{MediaID: albumID.Int64, FileID: req.FileID})
		}
		if seen[req.FileID] {
			continue
		}
		seen[req.FileID] = true
		if ready {
			status.Ready = append(status.Ready, req.FileID)
		} else if thumbnailKind(kind, source) != "" {
			missing = append(missing, req)
		}
	}
	err = rows.Err()
	rows.Close()
	if err != nil || len(missing) == 0 {
		return status, err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return status, err
	}
	defer tx.Rollback()
	missingIDs := make([]int64, 0, len(missing))
	until := time.Now().Add(visiblePriorityTTL).UnixMilli()
	for _, req := range missing {
		if err = enqueueThumbnail(ctx, tx, req, backgroundPriority, until, false); err != nil {
			return status, err
		}
		missingIDs = append(missingIDs, req.FileID)
	}
	missingJSON, _ := json.Marshal(missingIDs)
	rows, err = tx.QueryContext(ctx, `SELECT DISTINCT json_extract(payload_json,'$.fileId') FROM maintenance_task
		WHERE kind='preview_generation' AND state IN ('pending','running')
		AND json_extract(payload_json,'$.fileId') IN (SELECT value FROM json_each(?))`, string(missingJSON))
	if err != nil {
		return status, err
	}
	for rows.Next() {
		var id int64
		if err = rows.Scan(&id); err != nil {
			rows.Close()
			return status, err
		}
		status.Pending = append(status.Pending, id)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return status, err
	}
	if err = tx.Commit(); err == nil && len(status.Pending) > 0 {
		s.signal()
	}
	return status, err
}

// PriorityHandler accepts at most one small batch of registered file IDs.
//
//wails:ignore
func (s *Service) PriorityHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mimeType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || mimeType != "application/json" {
			http.Error(w, "JSON 요청이 필요합니다", http.StatusUnsupportedMediaType)
			return
		}
		var request struct {
			FileIDs  []int64 `json:"fileIds"`
			MediaIDs []int64 `json:"mediaIds"`
		}
		defer r.Body.Close()
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
		if err = decoder.Decode(&request); err != nil || len(request.FileIDs)+len(request.MediaIDs) == 0 || len(request.FileIDs)+len(request.MediaIDs) > maxVisibleFiles {
			http.Error(w, "파일 ID 목록을 확인하세요", http.StatusBadRequest)
			return
		}
		for _, ids := range [][]int64{request.FileIDs, request.MediaIDs} {
			for _, id := range ids {
				if id <= 0 {
					http.Error(w, "파일 ID를 확인하세요", http.StatusBadRequest)
					return
				}
			}
		}
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		status, err := s.prioritizeVisible(ctx, request.FileIDs, request.MediaIDs)
		if err != nil {
			http.Error(w, "썸네일 요청을 처리할 수 없습니다", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_ = json.NewEncoder(w).Encode(status)
	})
}
