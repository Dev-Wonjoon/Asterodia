package localimport_test

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Dev-Wonjoon/Asterodia/internal/engine"
	"github.com/Dev-Wonjoon/Asterodia/internal/localimport"
	"github.com/Dev-Wonjoon/Asterodia/internal/thumbnail"
)

func TestNativeImageVideoAudioImport(t *testing.T) {
	probe, magick := os.Getenv("ASTERODIA_TEST_FFPROBE_EXE"), os.Getenv("ASTERODIA_TEST_IMAGE_EXE")
	if !filepath.IsAbs(probe) || !filepath.IsAbs(magick) {
		t.Skip("실제 미디어 검사에는 FFprobe와 ImageMagick 절대 경로가 필요합니다")
	}
	ffmpeg := filepath.Join(filepath.Dir(probe), "ffmpeg.exe")
	f := newFixture(t)
	process := new(engine.ProcessRunner)
	for _, ext := range []string{"jpg", "png", "gif", "webp", "bmp", "tiff", "avif"} {
		path := filepath.Join(f.source, "한글 #이름[1]."+ext)
		result, err := process.Run(t.Context(), engine.ProcessRequest{Executable: magick, Directory: f.root, Timeout: 30 * time.Second, Arguments: []string{"-size", "16x12", "xc:red", path}})
		if err != nil {
			t.Fatalf("합성 %s: %s %v", ext, result.Stderr, err)
		}
	}
	if heic := os.Getenv("ASTERODIA_TEST_HEIC_FILE"); heic != "" {
		data, err := os.ReadFile(heic)
		if err != nil {
			t.Fatal(err)
		}
		if fmt.Sprintf("%x", sha256.Sum256(data)) != "7f8b363e4936c0666a25f64f3a92fda10bd8e5453be4592530b65a55dd98f3f2" {
			t.Fatal("HEIC 공식 예제 해시 불일치")
		}
		write(t, filepath.Join(f.source, "example.heic"), data)
	}
	for _, tc := range []struct {
		name string
		args []string
	}{
		{"video.mp4", []string{"-f", "lavfi", "-i", "color=c=blue:s=32x24:d=0.2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart"}},
		{"audio.mp3", []string{"-f", "lavfi", "-i", "sine=frequency=440:duration=0.2", "-c:a", "libmp3lame"}},
		{"audio.flac", []string{"-f", "lavfi", "-i", "sine=frequency=440:duration=0.2", "-c:a", "flac"}},
	} {
		args := append([]string{"-nostdin", "-hide_banner", "-loglevel", "error"}, tc.args...)
		args = append(args, filepath.Join(f.source, tc.name))
		result, err := process.Run(t.Context(), engine.ProcessRequest{Executable: ffmpeg, Directory: f.root, Timeout: 30 * time.Second, Arguments: args})
		if err != nil {
			t.Fatalf("미디어 생성: %v %s", err, result.Stderr)
		}
	}
	inspector := engine.LocalInspector{FFmpeg: ffmpeg, FFprobe: probe, ImageMagick: magick, Cache: filepath.Join(f.root, "cache"), InspectionThreads: 1}
	var updates atomic.Int32
	thumbs := thumbnail.NewService(f.db, filepath.Join(f.root, "cache", "thumbnails"), ffmpeg, func(int64) { updates.Add(1) })
	thumbs.ConfigureImages(inspector)
	if err := thumbs.Start(t.Context()); err != nil {
		t.Fatal(err)
	}
	defer thumbs.Close()
	f.service.Close()
	f.service = localimport.NewService(f.db, inspector, func() (string, error) { return f.source, nil }, thumbs.ScheduleMedia)
	defer f.service.Close()
	p := run(t, f, scan(t, f))
	want := 10
	if os.Getenv("ASTERODIA_TEST_HEIC_FILE") != "" {
		want++
	}
	if p.Job.Counts.Added != want || p.Job.Counts.FailedFolders != 0 {
		t.Fatalf("미디어 등록: %+v %+v", p.Job.Counts, p.Folders)
	}
	deadline := time.Now().Add(30 * time.Second)
	for updates.Load() < int32(want) && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if n := count(t, f, "SELECT count(*) FROM media_file WHERE kind IN ('image','video','audio') AND thumbnail_path IS NOT NULL"); n != int64(want) {
		rows, _ := f.db.Query("SELECT last_error FROM maintenance_task WHERE state='failed'")
		if rows != nil {
			defer rows.Close()
			for rows.Next() {
				var err string
				rows.Scan(&err)
				t.Log(err)
			}
		}
		t.Fatalf("표시용 캐시 생성: %d/%d", n, want)
	}
	// Decode failure must not quietly register an extension-only candidate.
	write(t, filepath.Join(f.source, "broken.mp4"), []byte("not a video"))
	p = run(t, f, scan(t, f))
	if p.Job.Counts.FailedFolders != 1 || count(t, f, "SELECT count(*) FROM media_file") != int64(want) {
		t.Fatalf("손상 파일 검사: %+v", p.Job.Counts)
	}
}

func TestImportAnimatedWebPWithManyFrames(t *testing.T) {
	f := newFixture(t)
	decodeChunk := func(encoded string) []byte {
		data, err := base64.StdEncoding.DecodeString(encoded)
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	// VP8L payload for an opaque 1024×768 frame and VP8 payload for a 16×16 subframe.
	large := decodeChunk("VlA4TDcAAAAv/8O/AAcQUcD+BwQCyf7kGxTR/4z//Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+838DAA==")
	small := decodeChunk("VlA4IDAAAADQAQCdASoQABAAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA=")
	frame := func(data []byte, width, height int) []byte {
		header := [16]byte{6: byte(width - 1), 7: byte((width - 1) >> 8), 9: byte(height - 1), 10: byte((height - 1) >> 8), 12: 30, 15: 2}
		chunk := binary.LittleEndian.AppendUint32([]byte("ANMF"), uint32(len(header)+len(data)))
		return append(append(chunk, header[:]...), data...)
	}
	animation := func(width, height int, frames ...[]byte) []byte {
		data := []byte("RIFF\x00\x00\x00\x00WEBPVP8X\x0a\x00\x00\x00")
		data = append(data, 2, 0, 0, 0, byte(width-1), byte((width-1)>>8), 0, byte(height-1), byte((height-1)>>8), 0)
		data = append(data, "ANIM\x06\x00\x00\x00\x00\x00\x00\x00\x02\x00"...)
		for _, chunk := range frames {
			data = append(data, chunk...)
		}
		binary.LittleEndian.PutUint32(data[4:], uint32(len(data)-8))
		return data
	}
	frames := make([][]byte, 129)
	for i := range frames[:128] {
		frames[i] = frame(large, 1024, 768)
	}
	frames[128] = frame(small, 16, 16)
	write(t, filepath.Join(f.source, "many-frames.WEBP"), animation(1024, 768, frames...))
	valid := frame(small, 16, 16)
	small[11] = 0 // Invalidate the VP8 keyframe signature in the final frame only.
	write(t, filepath.Join(f.source, "broken-late.webp"), animation(16, 16, valid, frame(small, 16, 16)))

	f.service.Close()
	inspector := engine.LocalInspector{ImageMagick: os.Getenv("ASTERODIA_TEST_IMAGE_EXE"), Cache: filepath.Join(f.root, "cache"), InspectionThreads: 1}
	f.service = localimport.NewService(f.db, inspector, func() (string, error) { return f.source, nil }, nil)
	defer f.service.Close()
	p := run(t, f, scan(t, f))
	files := ok(t, f.service.Files(t.Context(), localimport.Request{JobID: p.Job.ID, FileState: "failed"})).(localimport.FilePage).Files
	if p.Job.Counts.Added != 1 || p.Job.Counts.Failed != 1 {
		for _, file := range files {
			if file.Error != nil {
				t.Logf("%s: %s", file.Path, *file.Error)
			}
		}
		t.Fatalf("애니메이션 WebP 가져오기 결과: %+v", p.Job.Counts)
	}
	if len(files) != 1 || files[0].Path != "broken-late.webp" || files[0].Error == nil || !strings.Contains(*files[0].Error, "WebP 프레임 2 디코딩 실패") {
		t.Fatalf("손상된 마지막 프레임을 찾지 못했습니다: %+v", files)
	}
	if n := count(t, f, `SELECT count(*) FROM media_file WHERE title='many-frames.WEBP' AND kind='image' AND detected_format='webp' AND width=1024 AND height=768`); n != 1 {
		t.Fatal("애니메이션 WebP 캔버스 크기가 등록되지 않았습니다")
	}
}

func TestCancelKeepsCompletedFolders(t *testing.T) {
	f := newFixture(t)
	write(t, filepath.Join(f.source, "a", "first.png"), pngBytes(t, 8))
	write(t, filepath.Join(f.source, "b", "second.png"), pngBytes(t, 8))
	started := make(chan struct{})
	original := f.inspect
	f.inspect = func(ctx context.Context, path, kind string) (engine.LocalMetadata, error) {
		if strings.Contains(path, "second") {
			close(started)
			<-ctx.Done()
			return engine.LocalMetadata{}, ctx.Err()
		}
		return original(ctx, path, kind)
	}
	p := scan(t, f)
	ok(t, f.service.Run(t.Context(), localimport.Request{JobID: p.Job.ID}))
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("두 번째 폴더 검사 대기 실패")
	}
	// Different folders now inspect concurrently. The second inspection starting
	// no longer implies the first folder's durable completion checkpoint exists.
	deadline := time.Now().Add(5 * time.Second)
	for {
		current := ok(t, f.service.Get(t.Context(), localimport.Request{JobID: p.Job.ID})).(localimport.Page)
		if current.Job.Counts.CompletedFolders == 1 && current.Job.Counts.Added == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("첫 번째 폴더 완료 체크포인트 대기 실패", current.Job)
		}
		time.Sleep(10 * time.Millisecond)
	}
	ok(t, f.service.Cancel(t.Context(), localimport.Request{JobID: p.Job.ID}))
	p = wait(t, f.service, p.Job.ID, "cancelled")
	if p.Job.Counts.CompletedFolders != 1 || p.Job.Counts.Added != 1 || count(t, f, "SELECT count(*) FROM media_file") != 1 {
		t.Fatal("취소가 완료된 폴더를 되돌렸습니다")
	}
}
