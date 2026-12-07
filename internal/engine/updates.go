package engine

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

type UpdateStatus struct {
	LatestVersion string `json:"latestVersion"`
	Available     bool   `json:"available"`
	Error         string `json:"error,omitempty"`
}

func newerEngineVersion(latest, current string) bool {
	if !engineVersionPattern.MatchString(latest) || !engineVersionPattern.MatchString(current) {
		return false
	}
	a, b := strings.Split(latest, "."), strings.Split(current, ".")
	for i := range a {
		left, errA := strconv.ParseUint(a[i], 10, 64)
		right, errB := strconv.ParseUint(b[i], 10, 64)
		if errA != nil || errB != nil {
			return false
		}
		if left != right {
			return left > right
		}
	}
	return false
}

// CheckUpdates checks only stable releases; one unavailable upstream does not
// hide results from the other. It never downloads or executes an engine binary.
func (m *Manager) CheckUpdates(ctx context.Context) map[string]UpdateStatus {
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	results := make(map[string]UpdateStatus)
	for _, name := range []string{"yt-dlp", "gallery-dl"} {
		build, err := latestEngineBuild(ctx, name)
		status := UpdateStatus{}
		m.updateMu.Lock()
		if err != nil {
			delete(m.updates, name)
			status.Error = err.Error()
		} else {
			if m.updates == nil {
				m.updates = make(map[string]engineBuild)
			}
			m.updates[name] = build
			status.LatestVersion = build.Version
		}
		m.updateMu.Unlock()
		if err == nil {
			active, e := activeEngineBuild(m.binDir, name)
			status.Available = e == nil && newerEngineVersion(build.Version, active.Version)
		}
		results[name] = status
	}
	return results
}

func (m *Manager) Update(ctx context.Context, name, installID string) (bool, error) {
	return m.changeEngineBuild(ctx, name, installID, false)
}

func (m *Manager) Rollback(ctx context.Context, name, installID string) (bool, error) {
	return m.changeEngineBuild(ctx, name, installID, true)
}

func (m *Manager) changeEngineBuild(ctx context.Context, name, installID string, rollback bool) (success bool, changeErr error) {
	if _, err := updateSource(name); err != nil {
		return false, err
	}
	if runtime.GOOS != "windows" || runtime.GOARCH != "amd64" {
		return false, fmt.Errorf("현재 엔진 업데이트는 Windows x64만 지원합니다")
	}
	if installID == "" {
		return false, fmt.Errorf("설치 요청 식별자가 없습니다")
	}
	leave, allowed := m.UpdateGate.Enter()
	if !allowed {
		return false, fmt.Errorf("앱 업데이트 적용 후 다시 시도하세요")
	}
	defer leave()
	if !m.installMu.TryLock() {
		return false, fmt.Errorf("다른 엔진을 설치하거나 업데이트하고 있습니다")
	}
	defer m.installMu.Unlock()
	requestCtx := ctx
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	report := func(phase string, downloaded int64, total *int64) {
		if m.onInstallProgress != nil {
			m.onInstallProgress(InstallProgress{InstallID: installID, Engine: name, Phase: phase, Downloaded: downloaded, Total: total})
		}
	}
	defer func() {
		if m.onInstallProgress == nil {
			return
		}
		if changeErr != nil {
			m.onInstallProgress(InstallProgress{InstallID: installID, Engine: name, Phase: "failed", Error: changeErr.Error()})
		} else if success {
			report("completed", 0, nil)
		}
	}()
	report("preparing", 0, nil)
	var build engineBuild
	if rollback {
		previous, err := rollbackEngineBuild(m.binDir, name)
		if err != nil {
			return false, err
		}
		if previous == nil {
			return false, fmt.Errorf("복원할 이전 엔진 버전이 없습니다")
		}
		build = *previous
	} else {
		m.updateMu.Lock()
		build = m.updates[name]
		m.updateMu.Unlock()
		if build.Version == "" {
			var err error
			build, err = latestEngineBuild(ctx, name)
			if err != nil {
				return false, err
			}
		}
		active, err := activeEngineBuild(m.binDir, name)
		if err == nil && !newerEngineVersion(build.Version, active.Version) {
			return true, nil
		}
	}
	if err := build.validate(name); err != nil {
		return false, err
	}
	if err := os.MkdirAll(m.binDir, 0700); err != nil {
		return false, err
	}
	staging, err := os.MkdirTemp(m.binDir, ".engine-change-")
	if err != nil {
		return false, err
	}
	defer os.RemoveAll(staging)
	candidate := filepath.Join(staging, name+".exe")
	if rollback {
		err = copyEngineFile(filepath.Join(cachedBuildDirectory(m.binDir, name, build), name+".exe"), candidate)
	} else {
		report("downloading", 0, nil)
		err = downloadEngineAsset(ctx, build.URL, candidate, func(bytes int64, total *int64) { report("downloading", bytes, total) })
	}
	if err != nil {
		return false, err
	}
	report("verifying", 0, nil)
	if err = verifyEngineDigest(candidate, build.SHA256); err != nil {
		return false, err
	}
	if err = validateEngineBinary(candidate); err != nil {
		return false, err
	}
	if _, err = m.runner.readVersion(ctx, name, candidate, build.Version); err != nil {
		return false, err
	}
	if !rollback {
		notices, err := fetchEngineNotices(ctx, name, build)
		if err != nil {
			return false, err
		}
		if err = cacheEngineBuild(m.binDir, name, build, candidate, notices); err != nil {
			return false, err
		}
	}
	report("waiting", 0, nil)
	// Bound network/probe work, but allow long downloads to finish before commit.
	release, err := usageFor(m.binDir).acquire(requestCtx, true)
	if err != nil {
		return false, err
	}
	defer release()
	if err = requestCtx.Err(); err != nil {
		return false, err
	}
	report("committing", 0, nil)
	if err = m.commitEngineBuild(name, build, candidate, rollback); err != nil {
		return false, err
	}
	return true, nil
}

// The candidate is already verified and probed. Hold the exclusive usage lease
// across both renames; keeping both receipts makes interrupted commits readable.
func (m *Manager) commitEngineBuild(name string, build engineBuild, candidate string, recoverCurrent bool) error {
	if err := verifyEngineDigest(candidate, build.SHA256); err != nil {
		return err
	}
	before, err := loadEngineState(m.binDir, name)
	if err != nil {
		return err
	}
	var previous *engineBuild
	active, err := activeEngineBuild(m.binDir, name)
	if err == nil {
		if active.SHA256 == build.SHA256 {
			return nil
		}
		notices, noticeErr := readSmallEngineFile(filepath.Join(cachedBuildDirectory(m.binDir, name, active), "notices.txt"))
		if noticeErr != nil {
			notices = []byte(referenceEngineNotices(name))
		}
		if err = cacheEngineBuild(m.binDir, name, active, filepath.Join(m.binDir, name+".exe"), notices); err != nil {
			return err
		}
		previous = &active
	} else if !recoverCurrent && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err = saveEngineState(m.binDir, name, engineBuildState{Current: build, Previous: previous}); err != nil {
		return err
	}
	if err = replaceEngineBinary(candidate, filepath.Join(m.binDir, name+".exe")); err != nil {
		if restoreErr := saveEngineState(m.binDir, name, before); restoreErr != nil {
			return fmt.Errorf("엔진 교체 실패: %w; 설치 기록 복구 실패: %v", err, restoreErr)
		}
		return err
	}
	return nil
}
