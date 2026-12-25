package engine_test

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Dev-Wonjoon/Asterodia/internal/engine"
)

func TestYtdlpDownloadMerge(t *testing.T) {
	ytdlpPath := os.Getenv("ASTERODIA_TEST_YTDLP_EXE")
	ffprobePath := os.Getenv("ASTERODIA_TEST_FFPROBE_EXE")
	if ytdlpPath == "" && ffprobePath == "" {
		t.Skip("yt-dlp와 FFmpeg 실행 경로를 지정하세요")
	}
	if !filepath.IsAbs(ytdlpPath) || !filepath.IsAbs(ffprobePath) {
		t.Fatal("yt-dlp.exe와 ffprobe.exe의 절대 경로를 지정하세요")
	}

	root := ytdlpTestRoot(t)
	sourceDir, err := os.MkdirTemp(root, "merge-source-")
	if err != nil {
		t.Fatal(err)
	}

	ffmpegDir := filepath.Dir(ffprobePath)
	ffmpegPath := filepath.Join(ffmpegDir, "ffmpeg.exe")
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Minute)
	defer cancel()

	var runner engine.ProcessRunner
	run := func(t *testing.T, executable string, args ...string) string {
		t.Helper()
		result, err := runner.Run(ctx, engine.ProcessRequest{
			Executable: executable,
			Directory:  sourceDir,
			Timeout:    30 * time.Second,
			Arguments:  args,
		})
		if err != nil {
			t.Fatalf("%s 실행 실패: %v\n%s",
				filepath.Base(executable), err, result.Stderr)
		}
		return result.Stdout
	}

	for _, video := range []struct {
		size string
		file string
	}{
		{size: "854x480", file: "video-480.mp4"},
		{size: "1280x720", file: "video-720.mp4"},
	} {
		run(t, ffmpegPath,
			"-nostdin", "-loglevel", "error",
			"-f", "lavfi", "-i", "color=c=blue:s="+video.size+":d=1",
			"-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", video.file,
		)
	}
	run(t, ffmpegPath,
		"-nostdin", "-loglevel", "error",
		"-f", "lavfi", "-i", "sine=frequency=1000:duration=1",
		"-vn", "-c:a", "aac", "audio.m4a",
	)

	var requireRange atomic.Bool
	var requireTransportHeader atomic.Bool
	var rangedRequests atomic.Int32
	var videoAvailable, audioAvailable atomic.Int64
	var earlyRequests, mediaRequests atomic.Int32
	var forbiddenRequests, alternateRequests, initialChunks atomic.Int32
	files := http.FileServer(http.Dir(sourceDir))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/video-forbidden.mp4", "/audio-forbidden.m4a", "/alternate-forbidden.mp4":
			forbiddenRequests.Add(1)
			http.Error(w, "format unavailable", http.StatusForbidden)
			return
		case "/interrupted-video.mp4":
			if !strings.HasPrefix(r.Header.Get("Range"), "bytes=0-") {
				forbiddenRequests.Add(1)
				http.Error(w, "remaining ranges unavailable", http.StatusForbidden)
				return
			}
			initialChunks.Add(1)
			r.URL.Path = "/video-720.mp4"
		case "/alternate-video.mp4":
			alternateRequests.Add(1)
			r.URL.Path = "/video-720.mp4"
		}
		if requireTransportHeader.Load() && r.Header.Get("X-Extractor-Context") != "fixture-token" {
			http.Error(w, "extractor context missing", http.StatusForbidden)
			return
		}
		mediaRequests.Add(1)
		available := videoAvailable.Load()
		if r.URL.Path == "/audio.m4a" {
			available = audioAvailable.Load()
		}
		if time.Now().Unix() < available {
			earlyRequests.Add(1)
			http.Error(w, "media is not available yet", http.StatusForbidden)
			return
		}
		if requireRange.Load() && r.Method == http.MethodGet {
			var start, end int64
			if n, _ := fmt.Sscanf(r.Header.Get("Range"), "bytes=%d-%d", &start, &end); n != 2 || start < 0 || end < start || end-start+1 > 1024 {
				http.Error(w, "bounded Range request required", http.StatusBadRequest)
				return
			}
			rangedRequests.Add(1)
		}
		files.ServeHTTP(w, r)
	}))
	defer server.Close()

	originalURL := server.URL + "/watch?id=merge"
	raw := []byte(fmt.Sprintf(`{
	"id": "merge",
	"title": "Merge fixture",
	"extractor": "generic",
	"extractor_key": "Generic",
	"webpage_url": %q,
	"formats": [
		{"format_id":"a1","ext":"m4a","vcodec":"none","acodec":"aac","url":%q},
		{"format_id":"v480","ext":"mp4","height":480,"vcodec":"h264","acodec":"none","url":%q},
		{"format_id":"v720","ext":"mp4","height":720,"vcodec":"h264","acodec":"none","url":%q}
	]
}`, originalURL, server.URL+"/audio.m4a",
		server.URL+"/video-480.mp4", server.URL+"/video-720.mp4"))

	ytdlp := engine.Ytdlp{Executable: ytdlpPath, FFmpegLocation: ffmpegDir}
	for _, tc := range []struct {
		name              string
		quality           string
		wantHeight        int
		chunked           bool
		downloaderOptions string
		availability      string
		audioOnly         bool
		omitAvailability  bool
		transportHeader   bool
		blocked           string
		alternateHeight   int
		alternateFPS      int
		wantRetry         bool
		retryFails        bool
	}{
		{name: "best", quality: "best", wantHeight: 720},
		{name: "480", quality: "480", wantHeight: 480},
		{name: "chunked", quality: "best", wantHeight: 720, chunked: true, downloaderOptions: `{"http_chunk_size":1024}`},
		{name: "zero-chunk", quality: "best", wantHeight: 720, downloaderOptions: `{"http_chunk_size":0}`},
		{name: "negative-chunk", quality: "best", wantHeight: 720, downloaderOptions: `{"http_chunk_size":-1}`},
		{name: "null-options", quality: "best", wantHeight: 720, downloaderOptions: `null`},
		{name: "extractor-transport-header", quality: "best", wantHeight: 720, transportHeader: true},
		{name: "available-video", quality: "best", wantHeight: 720, availability: "video"},
		{name: "available-audio-merge", quality: "best", wantHeight: 720, availability: "audio"},
		{name: "available-audio-only", quality: "best", availability: "audio", audioOnly: true},
		{name: "available-past", quality: "best", wantHeight: 720, availability: "past"},
		{name: "available-null", quality: "best", wantHeight: 720, availability: "null"},
		{name: "missing-availability-reproduces-403", quality: "best", availability: "video", omitAvailability: true},
		{name: "cancel-availability-wait", quality: "best", availability: "cancel"},
		{name: "retry-video-forbidden", quality: "best", wantHeight: 720, blocked: "video", alternateHeight: 720, alternateFPS: 30, wantRetry: true},
		{name: "retry-after-a-partial-video", quality: "best", wantHeight: 720, blocked: "partial-video", alternateHeight: 720, alternateFPS: 30, wantRetry: true},
		{name: "skip-lower-resolution", quality: "best", blocked: "video", alternateHeight: 480, alternateFPS: 30},
		{name: "skip-different-frame-rate", quality: "best", blocked: "video", alternateHeight: 720, alternateFPS: 60},
		{name: "skip-audio-forbidden", quality: "best", blocked: "audio", alternateHeight: 720, alternateFPS: 30},
		{name: "stop-after-one-failed-retry", quality: "best", blocked: "video", alternateHeight: 720, alternateFPS: 30, wantRetry: true, retryFails: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			requireRange.Store(tc.chunked)
			requireTransportHeader.Store(tc.transportHeader)
			rangedRequests.Store(0)
			earlyRequests.Store(0)
			mediaRequests.Store(0)
			forbiddenRequests.Store(0)
			alternateRequests.Store(0)
			initialChunks.Store(0)
			videoAvailable.Store(0)
			audioAvailable.Store(0)
			now := time.Now().Unix()
			switch tc.availability {
			case "video":
				if tc.omitAvailability {
					videoAvailable.Store(math.MaxInt64)
				} else {
					videoAvailable.Store(now + 4)
				}
			case "audio":
				audioAvailable.Store(now + 4)
			case "cancel":
				videoAvailable.Store(now + 60)
				audioAvailable.Store(now + 60)
			}
			input := raw
			if tc.downloaderOptions != "" || tc.availability != "" || tc.transportHeader || tc.blocked != "" {
				var info map[string]any
				if err := json.Unmarshal(raw, &info); err != nil {
					t.Fatal(err)
				}
				for _, row := range info["formats"].([]any) {
					format := row.(map[string]any)
					if tc.transportHeader {
						format["http_headers"] = map[string]string{"X-Extractor-Context": "fixture-token"}
					}
					if tc.downloaderOptions != "" {
						format["downloader_options"] = json.RawMessage(tc.downloaderOptions)
					}
					if tc.availability != "" && !tc.omitAvailability {
						available := now - 60
						if format["ext"] == "m4a" && audioAvailable.Load() > 0 {
							available = audioAvailable.Load()
						} else if format["ext"] == "mp4" && videoAvailable.Load() > 0 {
							available = videoAvailable.Load()
						}
						format["available_at"] = available
						if tc.availability == "null" {
							format["available_at"] = nil
						}
					}
				}
				if tc.blocked != "" {
					formats := info["formats"].([]any)
					audio := formats[0].(map[string]any)
					video := formats[2].(map[string]any)
					video["fps"] = 30
					switch tc.blocked {
					case "audio":
						audio["url"] = server.URL + "/audio-forbidden.m4a"
					case "video":
						video["url"] = server.URL + "/video-forbidden.mp4"
					case "partial-video":
						video["url"] = server.URL + "/interrupted-video.mp4"
						video["downloader_options"] = map[string]int{"http_chunk_size": 1024}
					}
					alternateURL := server.URL + "/alternate-video.mp4"
					if tc.retryFails {
						alternateURL = server.URL + "/alternate-forbidden.mp4"
					}
					formats[2] = map[string]any{"format_id": "v720-alt", "ext": "mp4", "height": tc.alternateHeight,
						"fps": tc.alternateFPS, "vcodec": "h264", "acodec": "none", "url": alternateURL}
					formats = append(formats, video)
					if tc.retryFails {
						backup := map[string]any{"format_id": "v720-backup", "ext": "mp4", "height": tc.alternateHeight,
							"fps": tc.alternateFPS, "vcodec": "h264", "acodec": "none", "url": server.URL + "/alternate-video.mp4"}
						formats = append([]any{backup}, formats...)
					}
					info["formats"] = formats
				}
				input, err = json.Marshal(info)
				if err != nil {
					t.Fatal(err)
				}
			}
			targets, err := engine.ParseYtdlpTargets(input, originalURL)
			if err != nil {
				t.Fatal(err)
			}
			if len(targets) != 1 {
				t.Fatalf("대상 수: %d, 기대값: 1", len(targets))
			}
			stageDir, err := os.MkdirTemp(root, "merge-stage-")
			if err != nil {
				t.Fatal(err)
			}
			downloadCtx, stop := context.WithCancel(ctx)
			defer stop()
			var cancelledDuringSleep atomic.Bool
			var resets atomic.Int32
			var finishedTransfers sync.Map
			downloadCtx = engine.WithOutputObserver(downloadCtx, func(output engine.Output) {
				if output.Engine == "yt-dlp" && output.Stream == "system" && output.Text == engine.YtdlpTransferReset {
					resets.Add(1)
				}
				if tc.availability == "cancel" && strings.Contains(output.Text, "Sleeping") {
					cancelledDuringSleep.Store(true)
					stop()
				}
				const prefix = "__ASTERODIA_PROGRESS__:"
				if strings.HasPrefix(output.Text, prefix) {
					var frame struct {
						Streams  int    `json:"streams"`
						FormatID string `json:"formatId"`
						Download struct {
							Status string `json:"status"`
							Bytes  int64  `json:"downloaded_bytes"`
						} `json:"download"`
					}
					if json.Unmarshal([]byte(strings.TrimPrefix(output.Text, prefix)), &frame) == nil && frame.Download.Status == "finished" && frame.Download.Bytes > 0 {
						finishedTransfers.Store(frame.FormatID, frame.Streams)
					}
				}
			})
			options := engine.Options{Quality: tc.quality}
			if tc.audioOnly {
				options.Type = "audio"
			}
			started := time.Now()
			path, err := ytdlp.DownloadSingle(downloadCtx, targets[0], stageDir, options)
			if tc.availability == "cancel" {
				if err == nil || !cancelledDuringSleep.Load() || mediaRequests.Load() != 0 || time.Since(started) > 8*time.Second {
					t.Fatalf("대기 중 취소 실패: err=%v, sleep=%t, requests=%d, elapsed=%v", err, cancelledDuringSleep.Load(), mediaRequests.Load(), time.Since(started))
				}
				entries, readErr := os.ReadDir(stageDir)
				if readErr != nil || len(entries) != 0 {
					t.Fatalf("대기 중 취소 후 파일 잔존: %v, %v", entries, readErr)
				}
				return
			}
			if tc.omitAvailability {
				if err == nil || !strings.Contains(err.Error(), "403") || earlyRequests.Load() == 0 {
					t.Fatalf("필드 누락 시 403 미재현: err=%v, early=%d", err, earlyRequests.Load())
				}
				return
			}
			if tc.blocked != "" {
				wantReset := int32(0)
				if tc.wantRetry {
					wantReset = 1
				}
				if forbiddenRequests.Load() == 0 || resets.Load() != wantReset {
					t.Fatalf("403 재시도 횟수 불일치: 403=%d 진행률 초기화=%d 기대=%d 오류=%v", forbiddenRequests.Load(), resets.Load(), wantReset, err)
				}
				if !tc.wantRetry || tc.retryFails {
					if err == nil || !strings.Contains(err.Error(), "HTTP Error 403") || alternateRequests.Load() != 0 {
						t.Fatalf("예상한 403 실패가 유지되지 않았습니다: 오류=%v 대체 요청=%d", err, alternateRequests.Load())
					}
					if tc.retryFails {
						entries, readErr := os.ReadDir(stageDir)
						if readErr != nil || len(entries) != 0 || !strings.Contains(err.Error(), "같은 화질 스트림 재시도 실패") {
							t.Fatalf("재시도 실패 후 작업 폴더 또는 오류 불일치: %v, %v, %v", entries, readErr, err)
						}
					}
					return
				}
				if alternateRequests.Load() != 1 || (tc.blocked == "partial-video" && initialChunks.Load() == 0) {
					t.Fatalf("대체 스트림 또는 부분 전송 누락: 대체 요청=%d 초기 조각=%d", alternateRequests.Load(), initialChunks.Load())
				}
				entries, readErr := os.ReadDir(stageDir)
				if readErr != nil || len(entries) != 1 || entries[0].Name() != "media.mp4" || path != filepath.Join(stageDir, "media.mp4") {
					t.Fatalf("재시도 출력을 하나의 파일로 정리하지 못했습니다: %v, %v, %v", entries, readErr, err)
				}
			}
			if err != nil {
				t.Fatalf("병합 실패: %v", err)
			}
			wantTransfers, transferCount := 2, 0
			if tc.audioOnly {
				wantTransfers = 1
			}
			finishedTransfers.Range(func(key, value any) bool {
				transferCount++
				if key == "" || value != wantTransfers {
					t.Errorf("진행률 스트림 식별 불일치: %v / %v", key, value)
				}
				return true
			})
			if transferCount != wantTransfers {
				t.Fatalf("영상·오디오 진행률 누락: %d / %d", transferCount, wantTransfers)
			}
			if earlyRequests.Load() != 0 {
				t.Fatalf("다운로드 가능 시각 전 요청: %d회", earlyRequests.Load())
			}
			if tc.chunked && rangedRequests.Load() < 4 {
				t.Fatalf("영상·오디오 분할 요청 누락: %d회", rangedRequests.Load())
			}

			output := run(t, ffprobePath,
				"-v", "error", "-show_streams",
				"-show_entries", "stream=codec_type,height",
				"-of", "json", "-i", path,
			)
			var media struct {
				Streams []struct {
					Type   string `json:"codec_type"`
					Height int    `json:"height"`
				} `json:"streams"`
			}
			if err := json.Unmarshal([]byte(output), &media); err != nil {
				t.Fatal(err)
			}

			var height, audioTracks int
			for _, stream := range media.Streams {
				switch stream.Type {
				case "video":
					height = stream.Height
				case "audio":
					audioTracks++
				}
			}
			wantStreams := 2
			if tc.audioOnly {
				wantStreams = 1
			}
			if len(media.Streams) != wantStreams || height != tc.wantHeight || audioTracks != 1 {
				t.Fatalf("스트림 불일치: 총 %d개, 영상 높이 %d (기대 %d), 오디오 %d개",
					len(media.Streams), height, tc.wantHeight, audioTracks)
			}
			t.Logf("%dp 병합 확인: %s", height, path)
		})
	}
}
