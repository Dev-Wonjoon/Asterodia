package media

import (
	"math"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/Dev-Wonjoon/Asterodia/internal/engine"
)

func TestVideoFrameWindowKeepsVariablePresentationTimestamps(t *testing.T) {
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("ffmpeg is unavailable")
	}
	ffprobe, err := exec.LookPath("ffprobe")
	if err != nil {
		t.Skip("ffprobe is unavailable")
	}
	path := filepath.Join(t.TempDir(), "variable.mp4")
	args := []string{"-v", "error", "-f", "lavfi", "-i", "testsrc=size=64x48:rate=10:duration=3",
		"-vf", `select=eq(n\,0)+eq(n\,1)+eq(n\,3)+eq(n\,6)+eq(n\,7)+eq(n\,11)+eq(n\,18)+eq(n\,24)+eq(n\,27)`,
		"-fps_mode", "vfr", "-c:v", "mpeg4", "-pix_fmt", "yuv420p", path}
	if output, err := exec.CommandContext(t.Context(), ffmpeg, args...).CombinedOutput(); err != nil {
		t.Fatalf("create variable-rate fixture: %v\n%s", err, output)
	}
	editor := engine.VideoEditor{FFmpeg: ffmpeg, FFprobe: ffprobe}
	window, err := readVideoFrameWindow(t.Context(), editor, path, .31)
	if err != nil {
		t.Fatal(err)
	}
	expected := []float64{0, .1, .3, .6, .7, 1.1, 1.8}
	if !window.AtStart || window.AtEnd || len(window.Times) != len(expected) {
		t.Fatalf("unexpected window: %+v", window)
	}
	for i, want := range expected {
		if math.Abs(window.Times[i]-want) > 0.00001 {
			t.Errorf("timestamp %d = %.6f, want %.6f", i, window.Times[i], want)
		}
	}
	last, err := readVideoFrameWindow(t.Context(), editor, path, 3)
	if err != nil {
		t.Fatal(err)
	}
	if !last.AtEnd || last.AtStart || math.Abs(last.Times[len(last.Times)-1]-2.7) > 0.00001 {
		t.Fatalf("unexpected final window: %+v", last)
	}
}
