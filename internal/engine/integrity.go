package engine

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
)

type enginePin struct{ URL, ArchiveSHA, BinarySHA string }

// BtbN retains the last build of each month longer than ordinary daily builds.
const ffmpegArchiveURL = "https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45/ffmpeg-N-129410-g7deb6639f9-win64-gpl.zip"
const ffmpegArchiveSHA = "18fbb8bf7aea6afd9defd850778e71f5944131b7cab49f5e32931fe8826a3822"

// Bootstrap digests are fixed in the app. Independent engine updates retain
// official checksums in their installation receipts instead of changing pins.
// Sources: official release SHA2-256SUMS/SHA256SUMS and the verified BtbN ZIP.
var enginePins = map[string]enginePin{
	"yt-dlp":      {"https://github.com/yt-dlp/yt-dlp/releases/download/2026.10.26/yt-dlp.exe", "f5389d3698ecde4ef06f4e6b1ce0294fe9ac1396228c8990b8d3416d6d177a7d", "f5389d3698ecde4ef06f4e6b1ce0294fe9ac1396228c8990b8d3416d6d177a7d"},
	"gallery-dl":  {"https://codeberg.org/mikf/gallery-dl/releases/download/v1.32.20/gallery-dl.exe", "e14e498e0d95a216b3019b4f899d813ebb322868052f4f0ecfa3a0600deb84b0", "e14e498e0d95a216b3019b4f899d813ebb322868052f4f0ecfa3a0600deb84b0"},
	"ffmpeg":      {ffmpegArchiveURL, ffmpegArchiveSHA, "2e15e00fc48f58ecf6951fb5f0353b5b11d9db3debfbdf8033d4f54a4e9d9dee"},
	"ffprobe":     {ffmpegArchiveURL, ffmpegArchiveSHA, "3ffd1982d81f7dd2bf1644fb9b7a69f5c956ba9a74cf9c54ba386470b18e27c6"},
	"imagemagick": {"https://github.com/ImageMagick/ImageMagick/releases/download/7.1.2-34/ImageMagick-7.1.2-34-portable-Q16-x64.7z", "52cc6a441c7884f5ff4274b410c9b90c4b7d54245dcdf4d32988bb4e4df4e5d1", "1232979c05fa7c4bd28a7a1d0101568b10afeb0c31b8a04414a463b4c0e007d0"},
}

// Official Visual Studio 2022 release catalog, Microsoft CRT x64 redist VSIX.
// Only its release OpenMP DLL is deployed; debug_nonredist files are excluded.
var imageRuntimePin = enginePin{
	URL:        "https://download.visualstudio.microsoft.com/download/pr/45d3b8dd-bced-4b37-9974-142f748d710c/4aaf54db0bfc9435f7c3660e1a00237a4b556042bfeea64bde44c2e0194e6ee5/Microsoft.VC.14.44.17.14.CRT.Redist.X64.base.vsix",
	ArchiveSHA: "4aaf54db0bfc9435f7c3660e1a00237a4b556042bfeea64bde44c2e0194e6ee5",
	BinarySHA:  "55aba23cdcd6484fbb06f4155b8ca75adfce7a881f10afd0c49457165e677164",
}

var integrityRoot struct {
	sync.RWMutex
	path string
}

// ConfigureIntegrityRoot is called once by the desktop app before services start.
func ConfigureIntegrityRoot(path string) {
	integrityRoot.Lock()
	defer integrityRoot.Unlock()
	if path == "" {
		integrityRoot.path = ""
		return
	}
	integrityRoot.path = filepath.Clean(path)
}

func verifyEngineDigest(path, digest string, previousDigests ...string) error {
	if len(digest) != 64 {
		return fmt.Errorf("엔진 무결성 정보가 없습니다")
	}
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxEngineFileSize {
		return fmt.Errorf("엔진은 일반 파일이어야 합니다")
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) {
		return fmt.Errorf("엔진 파일이 변경됐습니다")
	}
	h := sha256.New()
	if _, err = io.Copy(h, f); err != nil {
		return err
	}
	actual := hex.EncodeToString(h.Sum(nil))
	if actual != digest && !slices.Contains(previousDigests, actual) {
		return fmt.Errorf("엔진 SHA-256 검증에 실패했습니다. 설정에서 다시 설치하세요")
	}
	return nil
}

func verifyManagedExecutable(path string) error {
	integrityRoot.RLock()
	root := integrityRoot.path
	integrityRoot.RUnlock()
	if root == "" {
		return nil
	}
	rel, err := filepath.Rel(root, path)
	if err != nil || !filepath.IsLocal(rel) {
		return nil
	}
	for _, definition := range binaryDefinitions() {
		candidate := rel
		// Install probes execute before an atomic commit, inside Manager's
		// staging directory. They must pass the same pinned-file checks.
		if directory, staged, ok := strings.Cut(rel, string(filepath.Separator)); ok && strings.HasPrefix(directory, ".install-"+definition.name+"-") {
			candidate = staged
		}
		if filepath.Clean(candidate) == filepath.Clean(definition.filename) {
			var err error
			if filepath.Clean(rel) == filepath.Clean(definition.filename) {
				err = verifyInstalledEngine(root, definition.name, path)
			} else {
				err = verifyEngineDigest(path, enginePins[definition.name].BinarySHA)
			}
			if err != nil {
				return err
			}
			if definition.name == "imagemagick" {
				return verifyImageRuntime(filepath.Dir(path))
			}
			return nil
		}
	}
	return fmt.Errorf("관리 대상 엔진 실행 파일이 아닙니다")
}

func verifyInstalledEngine(root, name, path string) error {
	switch name {
	case "yt-dlp", "gallery-dl":
		build, err := activeEngineBuild(root, name)
		if err != nil {
			return err
		}
		return verifyEngineDigest(path, build.SHA256)
	case "ffmpeg":
		// Accept the previous bootstrap only for an already installed executable.
		return verifyEngineDigest(path, enginePins[name].BinarySHA, "60040c633742e8c0d3b697ab5e86ad804ec5ca1b287e1851aa2a9684c612d216")
	case "ffprobe":
		return verifyEngineDigest(path, enginePins[name].BinarySHA, "2136f4e6de45e53c5d3c05b1e3eed2a8376e62a6d3597604dd9a18bfcfd59d53")
	}
	return verifyEngineDigest(path, enginePins[name].BinarySHA)
}
