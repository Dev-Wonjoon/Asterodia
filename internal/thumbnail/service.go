package thumbnail

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	_ "image/gif"
	"image/jpeg"
	_ "image/png"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/Dev-Wonjoon/Asterodia/internal/api"
	"github.com/Dev-Wonjoon/Asterodia/internal/engine"
	"golang.org/x/image/draw"
	"golang.org/x/image/vector"
)

type Request struct {
	MediaID int64 `json:"mediaId"`
	FileID  int64 `json:"fileId"`
}
type Status struct {
	State    string  `json:"state"`
	TaskID   *string `json:"taskId"`
	CanRetry bool    `json:"canRetry"`
}
type Service struct {
	cacheMu        sync.Mutex
	UpdateGate     *api.UpdateGate
	preview        func(context.Context, string, string) (json.RawMessage, error)
	previewMu      sync.Mutex
	db             *sql.DB
	cache, ffmpeg  string
	imageInspector *engine.LocalInspector
	notify         func(int64)
	mu             sync.Mutex
	ctx            context.Context
	cancel         context.CancelFunc
	wake           chan struct{}
	wg             sync.WaitGroup
	closed         bool
	started        bool
	scanRequested  bool
	logTimings     bool
	workerLimit    int
}

func NewService(db *sql.DB, cache, ffmpeg string, notify func(int64)) *Service {
	ctx, cancel := context.WithCancel(context.Background())
	workers := 1
	if os.Getenv("ASTERODIA_THUMBNAIL_WORKERS") == "2" {
		workers = 2
	}
	s := &Service{db: db, cache: cache, ffmpeg: ffmpeg, notify: notify, ctx: ctx, cancel: cancel,
		wake: make(chan struct{}, 1), logTimings: os.Getenv("ASTERODIA_THUMBNAIL_TIMINGS") == "1", workerLimit: workers}
	return s
}

//wails:ignore
func (s *Service) ConfigureImages(inspector engine.LocalInspector) { s.imageInspector = &inspector }

//wails:ignore
func (s *Service) Start(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return fmt.Errorf("앱을 종료하고 있습니다")
	}
	if s.started {
		return nil
	}
	// Interrupted generation never reuses a partial image.
	if _, err := s.db.ExecContext(ctx, "UPDATE maintenance_task SET state='pending' WHERE kind='preview_generation' AND state='running'"); err != nil {
		return err
	}
	s.wg.Add(1)
	s.started = true
	s.scanRequested = true
	go s.worker()
	s.signal()
	return nil
}

//wails:ignore
func (s *Service) Close() { s.mu.Lock(); s.closed = true; s.cancel(); s.mu.Unlock(); s.wg.Wait() }
func (s *Service) signal() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}
func (s *Service) Get(ctx context.Context, req Request) api.Result {
	if req.MediaID <= 0 || req.FileID <= 0 {
		return api.Failure("INVALID_ARGUMENT", "묶음과 파일 ID가 필요합니다")
	}
	var kind, path string
	var thumb *string
	if err := s.db.QueryRowContext(ctx, "SELECT kind,filepath,thumbnail_path FROM media_file WHERE id=? AND media_id=?", req.FileID, req.MediaID).Scan(&kind, &path, &thumb); err != nil {
		if err == sql.ErrNoRows {
			return api.Failure("NOT_FOUND", "파일 등록을 찾을 수 없습니다")
		}
		return api.Failure("INTERNAL_ERROR", "썸네일 상태를 읽지 못했습니다")
	}
	if thumbnailExists(thumb) {
		return api.Success(Status{State: "registered"})
	}
	if thumbnailKind(kind, path) == "" {
		return api.Success(Status{State: "unsupported"})
	}
	var id, state string
	err := s.db.QueryRowContext(ctx, `SELECT id,state FROM maintenance_task WHERE kind='preview_generation' AND json_extract(payload_json,'$.fileId')=? AND json_extract(payload_json,'$.mediaId')=? ORDER BY created_at DESC,rowid DESC LIMIT 1`, req.FileID, req.MediaID).Scan(&id, &state)
	if err != nil && err != sql.ErrNoRows {
		return api.Failure("INTERNAL_ERROR", "썸네일 작업을 읽지 못했습니다")
	}
	if err == nil && (state == "pending" || state == "running") {
		return api.Success(Status{State: state, TaskID: &id})
	}
	if err == nil && state == "failed" {
		return api.Success(Status{State: "failed", TaskID: &id, CanRetry: true})
	}
	return api.Success(Status{State: "missing", CanRetry: true})
}
func (s *Service) Retry(ctx context.Context, req Request) api.Result {
	status := s.Get(ctx, req)
	if !status.OK {
		return status
	}
	current := status.Data.(Status)
	if !current.CanRetry {
		if current.State == "running" || current.State == "registered" {
			return status
		}
		if current.State != "pending" {
			return api.Failure("NOT_RETRYABLE", "이 파일은 썸네일을 생성할 수 없습니다")
		}
	}
	if err := s.schedule(ctx, req, retryPriority); err != nil {
		return api.Failure("INTERNAL_ERROR", err.Error())
	}
	return s.Get(ctx, req)
}
func (s *Service) schedule(ctx context.Context, req Request, priority int) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return fmt.Errorf("앱을 종료하고 있습니다")
	}
	// Scheduling callers may hold an older scan snapshot. Serialize this fresh
	// check with publication so a just-completed thumbnail is never requeued.
	var thumb *string
	if err := s.db.QueryRowContext(ctx, "SELECT thumbnail_path FROM media_file WHERE id=? AND media_id=?", req.FileID, req.MediaID).Scan(&thumb); err != nil {
		return err
	}
	if thumbnailExists(thumb) {
		return nil
	}
	err := enqueueThumbnail(ctx, s.db, req, priority, 0, true)
	if err == nil {
		s.signal()
	}
	return err
}

//wails:ignore
func (s *Service) ScheduleMedia(mediaID int64) {
	rows, err := s.db.Query("SELECT id,kind,filepath,thumbnail_path FROM media_file WHERE media_id=? AND kind IN ('image','video','audio','unknown')", mediaID)
	if err != nil {
		return
	}
	ids := []int64{}
	for rows.Next() {
		var id int64
		var kind, path string
		var thumb *string
		if rows.Scan(&id, &kind, &path, &thumb) == nil && thumbnailKind(kind, path) != "" && !thumbnailExists(thumb) {
			ids = append(ids, id)
		}
	}
	rows.Close()
	for _, id := range ids {
		_ = s.schedule(s.ctx, Request{mediaID, id}, newFilePriority)
	}
}
func (s *Service) worker() {
	defer s.wg.Done()
	// One dispatcher owns the queue order and backfill cursor for all conversion slots.
	active := make(chan struct{}, s.workerLimit)
	var cursor int64
	scanning := false
	priorityTurns := 0
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-s.wake:
		}
	drain:
		for s.ctx.Err() == nil {
			select {
			case active <- struct{}{}:
			default:
				break drain
			}
			if !scanning && s.takeScanRequest() {
				scanning = true
				cursor = 0
			}
			claimStarted := time.Now()
			id, payload, createdAt, err := s.claimThumbnail(s.ctx, priorityTurns >= priorityBurst)
			if err != nil {
				<-active
				if err == sql.ErrNoRows && scanning {
					var more bool
					cursor, more, err = s.backfillBatch(s.ctx, cursor)
					scanning = more && err == nil
					if err == nil {
						continue
					}
				}
				break
			}
			priorityTurns = (priorityTurns + 1) % (priorityBurst + 1)
			timing := thumbnailTiming{
				queueWait: time.Duration(max(0, claimStarted.UnixMilli()-createdAt)) * time.Millisecond,
				claimDB:   time.Since(claimStarted),
			}
			s.wg.Go(func() {
				defer func() {
					<-active
					s.signal()
				}()
				s.processThumbnail(id, payload, timing)
			})
		}
	}
}

type thumbnailTiming struct {
	queueWait, claimDB, readDB, verifySource, convert, publishLock, publishDB, finishDB time.Duration
}

func (s *Service) processThumbnail(id, payload string, timing thumbnailTiming) {
	var req Request
	err := json.Unmarshal([]byte(payload), &req)
	if err == nil {
		err = s.generate(s.ctx, req, &timing)
	}
	state := "completed"
	var message any
	if err != nil {
		state = "failed"
		message = err.Error()
		if s.ctx.Err() != nil {
			state = "pending"
			message = nil
		}
	}
	finishStarted := time.Now()
	_, dbErr := s.db.ExecContext(context.Background(), "UPDATE maintenance_task SET state=?,last_error=?,updated_at=? WHERE id=?", state, message, finishStarted.UnixMilli(), id)
	timing.finishDB = time.Since(finishStarted)
	if s.logTimings {
		slog.Info("thumbnail timing", "file_id", req.FileID, "state", state, "finish_saved", dbErr == nil,
			"queue_wait", timing.queueWait, "claim_db", timing.claimDB, "read_db", timing.readDB,
			"verify_source", timing.verifySource, "convert", timing.convert, "publish_lock", timing.publishLock,
			"publish_db", timing.publishDB, "finish_db", timing.finishDB)
	}
	if s.notify != nil {
		s.notify(req.MediaID)
	}
}

func sourceHash(ctx context.Context, path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	buffer := make([]byte, 1024*1024)
	for {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		n, readErr := f.Read(buffer)
		_, _ = h.Write(buffer[:n])
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return "", readErr
		}
	}
	return fmt.Sprintf("%x", h.Sum(nil)), nil
}
func (s *Service) generate(ctx context.Context, req Request, timing *thumbnailTiming) error {
	var path, kind string
	var hash, thumb *string
	phaseStarted := time.Now()
	err := s.db.QueryRowContext(ctx, "SELECT filepath,kind,content_hash,thumbnail_path FROM media_file WHERE id=? AND media_id=?", req.FileID, req.MediaID).Scan(&path, &kind, &hash, &thumb)
	timing.readDB = time.Since(phaseStarted)
	if err != nil {
		return err
	}
	if thumbnailExists(thumb) {
		return nil
	}
	storedKind := kind
	kind = thumbnailKind(kind, path)
	if kind == "" {
		return fmt.Errorf("썸네일을 지원하지 않는 파일입니다")
	}
	before, err := os.Stat(path)
	if err != nil {
		return err
	}
	if !before.Mode().IsRegular() {
		return fmt.Errorf("원본이 일반 파일이 아닙니다")
	}
	phaseStarted = time.Now()
	fingerprint, err := sourceHash(ctx, path)
	timing.verifySource = time.Since(phaseStarted)
	if err != nil {
		return err
	}
	if hash != nil && fingerprint != *hash {
		return fmt.Errorf("원본 파일이 변경되었습니다")
	}
	if err = os.MkdirAll(s.cache, 0700); err != nil {
		return err
	}
	key := sha256.Sum256([]byte(fmt.Sprintf("%d:%s:jpeg-v1", req.FileID, fingerprint)))
	dest := filepath.Join(s.cache, fmt.Sprintf("%x.jpg", key))
	temp, err := os.CreateTemp(s.cache, "thumbnail-*.jpg")
	if err != nil {
		return err
	}
	tmp := temp.Name()
	temp.Close()
	defer os.Remove(tmp)

	phaseStarted = time.Now()
	err = s.renderThumbnail(ctx, req.FileID, kind, path, tmp)
	timing.convert = time.Since(phaseStarted)
	if err != nil {
		return err
	}
	preview, err := os.Open(tmp)
	if err != nil {
		return err
	}
	previewSize, _, decodeErr := image.DecodeConfig(preview)
	preview.Close()
	if decodeErr != nil || previewSize.Width < 1 || previewSize.Height < 1 || previewSize.Width > 480 || previewSize.Height > 480 {
		return fmt.Errorf("생성된 썸네일 이미지를 확인할 수 없습니다")
	}
	after, err := os.Stat(path)
	if err != nil {
		return err
	}
	phaseStarted = time.Now()
	current, err := sourceHash(ctx, path)
	timing.verifySource += time.Since(phaseStarted)
	if err != nil {
		return err
	}
	if before.Size() != after.Size() || before.ModTime() != after.ModTime() || fingerprint != current {
		return fmt.Errorf("썸네일 생성 중 원본이 변경되었습니다")
	}
	phaseStarted = time.Now()
	s.mu.Lock()
	timing.publishLock = time.Since(phaseStarted)
	defer s.mu.Unlock()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err = os.Rename(tmp, dest); err != nil {
		return err
	}
	phaseStarted = time.Now()
	result, err := s.db.ExecContext(ctx, "UPDATE media_file SET thumbnail_path=?,thumbnail_origin='app_generated',kind=? WHERE id=? AND media_id=? AND filepath=? AND content_hash IS ? AND kind=?", dest, kind, req.FileID, req.MediaID, path, hash, storedKind)
	timing.publishDB = time.Since(phaseStarted)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return fmt.Errorf("등록된 원본 정보가 변경되었습니다")
	}
	return nil
}

func (s *Service) renderThumbnail(ctx context.Context, fileID int64, kind, path, tmp string) error {
	switch kind {
	case "image":
		isWebP := strings.EqualFold(filepath.Ext(path), ".webp")
		var imageErr error
		_, imageEngineError := os.Stat(s.imageInspectorPath())
		if s.imageInspector != nil && imageEngineError == nil {
			imageErr = s.imageInspector.ImagePreview(ctx, path, tmp)
			if imageErr == nil || !isWebP {
				return imageErr
			}
			if ctx.Err() != nil {
				return ctx.Err()
			}
		}
		if isWebP {
			fallbackErr := (engine.VideoEditor{FFmpeg: s.ffmpeg}).WebPThumbnail(ctx, path, tmp)
			if fallbackErr != nil && imageErr != nil {
				return errors.Join(imageErr, fmt.Errorf("FFmpeg WebP 재시도 실패: %w", fallbackErr))
			}
			return fallbackErr
		}
		f, e := os.Open(path)
		if e != nil {
			return e
		}
		cfg, _, e := image.DecodeConfig(f)
		if e != nil || cfg.Width <= 0 || cfg.Height <= 0 || int64(cfg.Width)*int64(cfg.Height) > 40_000_000 {
			f.Close()
			return fmt.Errorf("썸네일 이미지의 크기 또는 형식을 지원하지 않습니다")
		}
		if _, e = f.Seek(0, 0); e != nil {
			f.Close()
			return e
		}
		img, _, e := image.Decode(f)
		f.Close()
		if e != nil {
			return e
		}
		width, height := cfg.Width, cfg.Height
		if width > 480 || height > 480 {
			if width >= height {
				height = height * 480 / width
				width = 480
			} else {
				width = width * 480 / height
				height = 480
			}
		}
		if width < 1 {
			width = 1
		}
		if height < 1 {
			height = 1
		}
		small := image.NewRGBA(image.Rect(0, 0, width, height))
		bounds := img.Bounds()
		for y := 0; y < height; y++ {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			for x := 0; x < width; x++ {
				small.Set(x, y, img.At(bounds.Min.X+x*cfg.Width/width, bounds.Min.Y+y*cfg.Height/height))
			}
		}
		out, e := os.OpenFile(tmp, os.O_WRONLY|os.O_TRUNC, 0600)
		if e != nil {
			return e
		}
		e = jpeg.Encode(out, small, &jpeg.Options{Quality: 85})
		if e == nil {
			e = out.Sync()
		}
		closeErr := out.Close()
		if e != nil {
			return e
		}
		if closeErr != nil {
			return closeErr
		}
	case "audio":
		return s.audioArtwork(ctx, fileID, path, tmp)
	case "video":
		_, err := new(engine.ProcessRunner).Run(ctx, engine.ProcessRequest{Executable: s.ffmpeg, Directory: s.cache, Timeout: time.Minute, Arguments: []string{"-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-protocol_whitelist", "file,pipe", "-i", path, "-frames:v", "1", "-vf", "scale=480:480:force_original_aspect_ratio=decrease", "-update", "1", tmp}})
		return err
	default:
		return fmt.Errorf("썸네일을 지원하지 않는 파일입니다")
	}
	return nil
}

func (s *Service) audioArtwork(ctx context.Context, fileID int64, source, destination string) error {
	// Reuse existing artwork locally; thumbnail generation never rediscovers a URL.
	if cached, err := s.cachedAudioArtwork(ctx, fileID); err != nil {
		return err
	} else if cached != "" {
		if err = resizeAudioArtwork(cached, destination); err == nil {
			return nil
		}
	}
	result, err := new(engine.ProcessRunner).Run(ctx, engine.ProcessRequest{Executable: s.ffmpeg, Directory: s.cache, Timeout: time.Minute, Arguments: []string{"-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-protocol_whitelist", "file,pipe", "-i", source, "-map", "0:v:0", "-an", "-frames:v", "1", "-vf", "scale=480:480:force_original_aspect_ratio=decrease", "-update", "1", destination}})
	if err == nil {
		return nil
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if !strings.Contains(result.Stderr, "matches no streams") {
		return err
	}
	// A valid audio file without embedded artwork gets a stable local cover.
	img := image.NewRGBA(image.Rect(0, 0, 480, 480))
	draw.Draw(img, img.Bounds(), image.NewUniform(color.RGBA{24, 36, 54, 255}), image.Point{}, draw.Src)
	note := vector.NewRasterizer(480, 480)
	note.MoveTo(190, 180)
	note.LineTo(320, 145)
	note.LineTo(320, 292)
	note.CubeTo(320, 330, 250, 345, 250, 310)
	note.CubeTo(250, 285, 288, 275, 304, 282)
	note.LineTo(304, 183)
	note.LineTo(206, 210)
	note.LineTo(206, 322)
	note.CubeTo(206, 360, 136, 375, 136, 340)
	note.CubeTo(136, 315, 174, 305, 190, 312)
	note.ClosePath()
	note.Draw(img, img.Bounds(), image.NewUniform(color.RGBA{148, 163, 184, 255}), image.Point{})
	return writeAudioArtwork(img, destination)
}

func resizeAudioArtwork(source, destination string) error {
	f, err := os.Open(source)
	if err != nil {
		return err
	}
	defer f.Close()
	config, _, err := image.DecodeConfig(io.LimitReader(f, 16<<20))
	if err != nil || config.Width < 1 || config.Height < 1 || int64(config.Width)*int64(config.Height) > 40_000_000 {
		return fmt.Errorf("오디오 표지 크기를 확인할 수 없습니다")
	}
	if _, err = f.Seek(0, 0); err != nil {
		return err
	}
	img, _, err := image.Decode(io.LimitReader(f, 16<<20))
	if err != nil {
		return err
	}
	w, h := config.Width, config.Height
	if w > 480 || h > 480 {
		if w >= h {
			h, w = max(1, h*480/w), 480
		} else {
			w, h = max(1, w*480/h), 480
		}
	}
	resized := image.NewRGBA(image.Rect(0, 0, w, h))
	draw.Draw(resized, resized.Bounds(), image.White, image.Point{}, draw.Src)
	draw.ApproxBiLinear.Scale(resized, resized.Bounds(), img, img.Bounds(), draw.Over, nil)
	return writeAudioArtwork(resized, destination)
}

func writeAudioArtwork(img image.Image, destination string) error {
	f, err := os.OpenFile(destination, os.O_WRONLY|os.O_TRUNC, 0600)
	if err != nil {
		return err
	}
	err = jpeg.Encode(f, img, &jpeg.Options{Quality: 85})
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	return closeErr
}

func (s *Service) imageInspectorPath() string {
	if s.imageInspector == nil {
		return ""
	}
	return s.imageInspector.ImageMagick
}
