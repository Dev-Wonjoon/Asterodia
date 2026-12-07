package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/Dev-Wonjoon/Asterodia/internal/licenses"
)

type engineBuildState struct {
	Current  engineBuild  `json:"current"`
	Previous *engineBuild `json:"previous,omitempty"`
}

func pinnedEngineBuild(name string) engineBuild {
	definition, _ := lookupBinary(name)
	source, _ := updateSource(name)
	tag := definition.expectedVersion
	if name == "gallery-dl" {
		tag = "v" + tag
	}
	return engineBuild{Version: definition.expectedVersion, Tag: tag, URL: definition.downloadURL, SHA256: definition.sha256, ChecksumsURL: source.Download + tag + "/" + source.Checksums}
}

func updateDirectory(root, name string) string { return filepath.Join(root, ".engine-updates", name) }
func cachedBuildDirectory(root, name string, build engineBuild) string {
	return filepath.Join(updateDirectory(root, name), build.SHA256)
}

func readSmallEngineFile(path string) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > 2<<20 {
		return nil, fmt.Errorf("엔진 설치 기록·고지 파일이 올바르지 않습니다")
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, 2<<20+1))
}

func loadEngineState(root, name string) (engineBuildState, error) {
	if _, err := updateSource(name); err != nil {
		return engineBuildState{}, err
	}
	if err := validateUpdateDirectories(root, name); err != nil {
		return engineBuildState{}, err
	}
	data, err := readSmallEngineFile(filepath.Join(updateDirectory(root, name), "state.json"))
	if errors.Is(err, os.ErrNotExist) {
		return engineBuildState{Current: pinnedEngineBuild(name)}, nil
	}
	if err != nil {
		return engineBuildState{}, err
	}
	var state engineBuildState
	if err = json.Unmarshal(data, &state); err != nil {
		return state, fmt.Errorf("엔진 설치 기록 해석 실패: %w", err)
	}
	if err = state.Current.validate(name); err != nil {
		return state, err
	}
	if state.Previous != nil {
		if err = state.Previous.validate(name); err != nil {
			return state, err
		}
	}
	return state, nil
}

// Both records remain trusted during replacement. If the app exits between the
// metadata and executable renames, the old verified build still works at restart.
func activeEngineBuild(root, name string) (engineBuild, error) {
	state, err := loadEngineState(root, name)
	if err != nil {
		return engineBuild{}, err
	}
	binary := filepath.Join(root, name+".exe")
	if err = verifyEngineDigest(binary, state.Current.SHA256); err == nil {
		return state.Current, nil
	}
	if state.Previous != nil && verifyEngineDigest(binary, state.Previous.SHA256) == nil {
		return *state.Previous, nil
	}
	return engineBuild{}, err
}

func previousEngineBuild(root, name string, active engineBuild) *engineBuild {
	state, err := loadEngineState(root, name)
	if err != nil {
		return nil
	}
	var previous *engineBuild
	if state.Current.SHA256 != active.SHA256 {
		previous = &state.Current
	} else {
		previous = state.Previous
	}
	if previous == nil || previous.SHA256 == active.SHA256 {
		return nil
	}
	if verifyEngineDigest(filepath.Join(cachedBuildDirectory(root, name, *previous), name+".exe"), previous.SHA256) != nil {
		return nil
	}
	return previous
}

func rollbackEngineBuild(root, name string) (*engineBuild, error) {
	state, err := loadEngineState(root, name)
	if err != nil {
		return nil, err
	}
	active, err := activeEngineBuild(root, name)
	if err == nil {
		return previousEngineBuild(root, name, active), nil
	}
	// A broken current binary must not prevent restoring a verified backup.
	if state.Previous != nil && verifyEngineDigest(filepath.Join(cachedBuildDirectory(root, name, *state.Previous), name+".exe"), state.Previous.SHA256) == nil {
		return state.Previous, nil
	}
	return nil, nil
}

func makeUpdateDirectories(root, name string) error {
	for _, path := range []string{filepath.Join(root, ".engine-updates"), updateDirectory(root, name)} {
		if err := os.MkdirAll(path, 0700); err != nil {
			return err
		}
		info, err := os.Lstat(path)
		if err != nil {
			return err
		}
		if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("엔진 업데이트 경로가 일반 폴더가 아닙니다")
		}
	}
	return nil
}

func validateUpdateDirectories(root, name string) error {
	for _, path := range []string{filepath.Join(root, ".engine-updates"), updateDirectory(root, name)} {
		info, err := os.Lstat(path)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("엔진 업데이트 경로가 일반 폴더가 아닙니다")
		}
	}
	return nil
}

func saveEngineState(root, name string, state engineBuildState) error {
	if err := state.Current.validate(name); err != nil {
		return err
	}
	if state.Previous != nil {
		if err := state.Previous.validate(name); err != nil {
			return err
		}
	}
	if err := makeUpdateDirectories(root, name); err != nil {
		return err
	}
	data, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	file, err := os.CreateTemp(updateDirectory(root, name), "state-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	if _, err = file.Write(data); err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return replaceEngineBinary(file.Name(), filepath.Join(updateDirectory(root, name), "state.json"))
}

func copyEngineFile(source, destination string) error {
	input, err := os.Open(source)
	if err != nil {
		return err
	}
	defer input.Close()
	return writeEngineFile(destination, input)
}

func referenceEngineNotices(name string) string {
	var text strings.Builder
	text.WriteString("Reference notices shipped with Asterodia (versions stated below):\n\n")
	for _, entry := range licenses.List() {
		if entry.Name == name {
			fmt.Fprintf(&text, "%s %s\n%s\n\n%s", entry.Name, entry.Version, entry.Notice, entry.Text)
		}
	}
	return text.String()
}

func fetchEngineNotices(ctx context.Context, name string, build engineBuild) ([]byte, error) {
	source, _ := updateSource(name)
	files := []string{"LICENSE"}
	if name == "yt-dlp" {
		files = append(files, "THIRD_PARTY_LICENSES.txt")
	}
	var text strings.Builder
	fmt.Fprintf(&text, "%s %s\nDownload: %s\nSHA-256: %s\n\n", name, build.Version, build.URL, build.SHA256)
	for _, filename := range files {
		address := source.Raw + build.Tag + "/" + filename
		data, err := readReleaseData(ctx, address)
		if err != nil {
			return nil, fmt.Errorf("%s 라이선스 고지 조회: %w", name, err)
		}
		fmt.Fprintf(&text, "===== %s =====\nSource: %s\n\n%s\n\n", filename, address, data)
	}
	text.WriteString(referenceEngineNotices(name))
	if text.Len() > 2<<20 {
		return nil, fmt.Errorf("엔진 고지 파일이 너무 큽니다")
	}
	return []byte(text.String()), nil
}

func cacheEngineBuild(root, name string, build engineBuild, binary string, notices []byte) error {
	if err := build.validate(name); err != nil {
		return err
	}
	if err := verifyEngineDigest(binary, build.SHA256); err != nil {
		return err
	}
	if err := makeUpdateDirectories(root, name); err != nil {
		return err
	}
	directory := cachedBuildDirectory(root, name, build)
	if info, err := os.Lstat(directory); err == nil {
		if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("엔진 보관 경로가 일반 폴더가 아닙니다")
		}
		if err = verifyEngineDigest(filepath.Join(directory, name+".exe"), build.SHA256); err != nil {
			return err
		}
		_, err = readSmallEngineFile(filepath.Join(directory, "notices.txt"))
		return err
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	staging, err := os.MkdirTemp(updateDirectory(root, name), ".build-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(staging)
	if err = copyEngineFile(binary, filepath.Join(staging, name+".exe")); err != nil {
		return err
	}
	if err = verifyEngineDigest(filepath.Join(staging, name+".exe"), build.SHA256); err != nil {
		return err
	}
	if err = os.WriteFile(filepath.Join(staging, "notices.txt"), notices, 0600); err != nil {
		return err
	}
	data, err := json.MarshalIndent(build, "", "  ")
	if err != nil {
		return err
	}
	if err = os.WriteFile(filepath.Join(staging, "build.json"), data, 0600); err != nil {
		return err
	}
	return os.Rename(staging, directory)
}

// Licenses includes the actual independently installed engine notices offline.
func (m *Manager) Licenses() []licenses.Entry {
	entries := licenses.List()
	for _, name := range []string{"yt-dlp", "gallery-dl"} {
		build, err := activeEngineBuild(m.binDir, name)
		if err != nil {
			continue
		}
		data, err := readSmallEngineFile(filepath.Join(cachedBuildDirectory(m.binDir, name, build), "notices.txt"))
		if err != nil {
			continue
		}
		for i := range entries {
			if entries[i].Name == name {
				entries[i].Version = build.Version + " Windows executable"
				entries[i].SourceURL = build.URL
				entries[i].Text = string(data)
			}
		}
	}
	return entries
}
