package engine

import (
	"context"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func TestReleaseEngineDownloads(t *testing.T) {
	if os.Getenv("ASTERODIA_VERIFY_ENGINE_DOWNLOADS") != "1" {
		t.Skip("live release download check is opt-in")
	}

	pins := maps.Clone(enginePins)
	pins["imagemagick-openmp-runtime"] = imageRuntimePin
	seen := make(map[string]string, len(pins))
	for _, name := range slices.Sorted(maps.Keys(pins)) {
		pin := pins[name]
		if previousSHA, ok := seen[pin.URL]; ok {
			if previousSHA != pin.ArchiveSHA {
				t.Errorf("%s: conflicting SHA-256 values for %s", name, pin.URL)
			}
			t.Logf("%s uses the same download URL as an earlier check: %s", name, pin.URL)
			continue
		}
		seen[pin.URL] = pin.ArchiveSHA

		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Minute)
			defer cancel()
			path := filepath.Join(t.TempDir(), "download")
			if err := downloadEngineAsset(ctx, pin.URL, path, nil); err != nil {
				t.Fatalf("download %s: %v", pin.URL, err)
			}
			if err := verifyEngineDigest(path, pin.ArchiveSHA); err != nil {
				t.Fatalf("verify SHA-256 for %s: %v", pin.URL, err)
			}
			t.Logf("verified SHA-256 for %s", pin.URL)
		})
	}
}
