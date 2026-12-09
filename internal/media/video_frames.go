package media

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"sort"
	"strconv"
	"time"

	"github.com/Dev-Wonjoon/Asterodia/internal/engine"
)

const VideoFrameTimesRoute = "GET /api/files/{id}/frame-times"

type videoFrameReader interface {
	ProbeVideo(context.Context, string) (engine.LocalMetadata, error)
	ReadVideoClipTimeline(context.Context, string, engine.LocalMetadata, float64, float64) (engine.GIFTimeline, error)
}

type videoFrameWindow struct {
	Start   float64   `json:"start"`
	End     float64   `json:"end"`
	AtStart bool      `json:"atStart"`
	AtEnd   bool      `json:"atEnd"`
	Times   []float64 `json:"times"`
}

// VideoFrameTimesHandler reads timestamps from a registered video on demand.
func VideoFrameTimesHandler(library *Service, reader videoFrameReader) http.Handler {
	running := make(chan struct{}, 2)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id, idErr := strconv.ParseInt(r.PathValue("id"), 10, 64)
		at, timeErr := strconv.ParseFloat(r.URL.Query().Get("time"), 64)
		if idErr != nil || id <= 0 || timeErr != nil || at < 0 || math.IsNaN(at) || math.IsInf(at, 0) {
			http.Error(w, "영상과 재생 위치를 확인하세요", http.StatusBadRequest)
			return
		}
		select {
		case running <- struct{}{}:
			defer func() { <-running }()
		default:
			http.Error(w, "요청이 많습니다", http.StatusTooManyRequests)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
		defer cancel()
		source, err := library.OpenContent(ctx, id, "content")
		if err != nil {
			http.NotFound(w, r)
			return
		}
		defer source.File.Close()
		if source.Kind != "video" {
			http.NotFound(w, r)
			return
		}
		window, err := readVideoFrameWindow(ctx, reader, source.File.Name(), at)
		if err != nil {
			http.Error(w, "영상 프레임 시각을 읽지 못했습니다", http.StatusUnprocessableEntity)
			return
		}
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_ = json.NewEncoder(w).Encode(window)
	})
}

func readVideoFrameWindow(ctx context.Context, reader videoFrameReader, path string, at float64) (videoFrameWindow, error) {
	metadata, err := reader.ProbeVideo(ctx, path)
	if err != nil {
		return videoFrameWindow{}, err
	}
	if metadata.Duration == nil || *metadata.Duration <= 0 {
		return videoFrameWindow{}, errors.New("missing video duration")
	}
	duration := *metadata.Duration
	at = min(at, duration)
	// Start with a short interval. Long-held frames can require looking farther
	// away to find a neighbor, so expand only when the current window needs it.
	for radius := 2.0; ; radius *= 4 {
		start, end := max(0, at-radius), min(duration, at+radius)
		timeline, err := reader.ReadVideoClipTimeline(ctx, path, metadata, start, end)
		if ctx.Err() != nil {
			return videoFrameWindow{}, ctx.Err()
		}
		if err == nil && len(timeline.FrameTimes) > 0 {
			times := timeline.FrameTimes
			for i := range times {
				times[i] += timeline.StartTime
			}
			after := sort.Search(len(times), func(i int) bool { return times[i] > at+0.000001 })
			if (start == 0 || after >= 2) && (end == duration || after+1 < len(times)) {
				return videoFrameWindow{Start: start, End: end, AtStart: start == 0, AtEnd: end == duration, Times: times}, nil
			}
		}
		if start == 0 && end == duration {
			if err == nil {
				err = errors.New("missing video frame timestamps")
			}
			return videoFrameWindow{}, err
		}
	}
}
