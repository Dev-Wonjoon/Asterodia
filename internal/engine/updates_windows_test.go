package engine

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The test executable doubles as a tiny PE version probe. Copying it with
// distinct trailers gives two real executable builds without network access.
func TestMain(m *testing.M) {
	if version := os.Getenv("ASTERODIA_TEST_UPDATE_VERSION"); version != "" && len(os.Args) == 3 && os.Args[2] == "--version" {
		fmt.Println(version)
		os.Exit(0)
	}
	os.Exit(m.Run())
}

type releaseTransport func(*http.Request) (*http.Response, error)

func (f releaseTransport) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func mockReleaseHTTP(t *testing.T, responses map[string][]byte) {
	t.Helper()
	before := http.DefaultTransport
	http.DefaultTransport = releaseTransport(func(req *http.Request) (*http.Response, error) {
		data, ok := responses[req.URL.String()]
		status := http.StatusOK
		if !ok {
			status = http.StatusNotFound
			data = []byte("fixture not found")
		}
		return &http.Response{StatusCode: status, Header: make(http.Header), Body: io.NopCloser(bytes.NewReader(data)), ContentLength: int64(len(data)), Request: req}, nil
	})
	t.Cleanup(func() { http.DefaultTransport = before })
}

func fixtureBuild(name, version string, data []byte) engineBuild {
	source, _ := updateSource(name)
	tag := version
	if name == "gallery-dl" {
		tag = "v" + tag
	}
	return engineBuild{Version: version, Tag: tag, URL: source.Download + tag + "/" + name + ".exe", SHA256: fmt.Sprintf("%x", sha256.Sum256(data)), ChecksumsURL: source.Download + tag + "/" + source.Checksums}
}

func releaseJSON(name string, build engineBuild) []byte {
	source, _ := updateSource(name)
	data, _ := json.Marshal(map[string]any{"tag_name": build.Tag, "assets": []any{
		map[string]string{"name": name + ".exe", "browser_download_url": build.URL},
		map[string]string{"name": source.Checksums, "browser_download_url": build.ChecksumsURL},
	}})
	return data
}

func fixtureManager(t *testing.T) (*Manager, engineBuild, []byte) {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(self)
	if err != nil {
		t.Fatal(err)
	}
	data = append(data, []byte("old-build")...)
	root := t.TempDir()
	manager, _ := NewManager(root, nil)
	build := fixtureBuild("yt-dlp", "2026.10.26", data)
	if err = os.WriteFile(filepath.Join(root, "yt-dlp.exe"), data, 0600); err != nil {
		t.Fatal(err)
	}
	if err = saveEngineState(root, "yt-dlp", engineBuildState{Current: build}); err != nil {
		t.Fatal(err)
	}
	return manager, build, data
}

func TestEngineReleaseRequiresStableExactOfficialAssets(t *testing.T) {
	for _, name := range []string{"yt-dlp", "gallery-dl"} {
		build := fixtureBuild(name, "2026.12.06", []byte("MZfixture"))
		if _, err := parseEngineRelease(name, releaseJSON(name, build)); err != nil {
			t.Fatal(err)
		}
		for _, mutate := range []func(map[string]any){
			func(r map[string]any) { r["prerelease"] = true },
			func(r map[string]any) { r["draft"] = true },
			func(r map[string]any) { r["tag_name"] = "../nightly" },
			func(r map[string]any) {
				r["assets"].([]any)[0].(map[string]any)["browser_download_url"] = "https://evil.example/engine.exe"
			},
			func(r map[string]any) { r["assets"] = []any{} },
		} {
			var raw map[string]any
			_ = json.Unmarshal(releaseJSON(name, build), &raw)
			mutate(raw)
			data, _ := json.Marshal(raw)
			if _, err := parseEngineRelease(name, data); err == nil {
				t.Fatalf("unsafe release accepted: %s", data)
			}
		}
	}
	if _, err := updateSource("ffmpeg"); err == nil {
		t.Fatal("unsupported engine accepted")
	}
	if !newerEngineVersion("2026.12.06", "2026.10.26") || newerEngineVersion("1.9.0", "1.10.0") || newerEngineVersion("1.2.0", "1.2.0") {
		t.Fatal("incorrect version comparison")
	}
}

func TestEngineChecksumRejectsMissingInvalidAndDuplicate(t *testing.T) {
	digest := strings.Repeat("a", 64)
	for _, separator := range []string{"  ", " *"} {
		got, err := engineChecksum([]byte(digest+separator+"yt-dlp.exe\r\n"), "yt-dlp.exe")
		if err != nil || got != digest {
			t.Fatalf("checksum: %q %v", got, err)
		}
	}
	for _, text := range []string{"", "bad yt-dlp.exe", digest + " other.exe", digest + " yt-dlp.exe\n" + digest + " yt-dlp.exe"} {
		if _, err := engineChecksum([]byte(text), "yt-dlp.exe"); err == nil {
			t.Fatalf("invalid sums accepted: %q", text)
		}
	}
}

func TestEngineUpdateAndOfflineRollbackSurviveRestart(t *testing.T) {
	manager, old, data := fixtureManager(t)
	updated := append(append([]byte(nil), data...), []byte("new-build")...)
	next := fixtureBuild("yt-dlp", "2026.12.06", updated)
	source, _ := updateSource("yt-dlp")
	mockReleaseHTTP(t, map[string][]byte{
		source.API: releaseJSON("yt-dlp", next), next.ChecksumsURL: []byte(next.SHA256 + "  yt-dlp.exe\n"), next.URL: updated,
		source.Raw + next.Tag + "/LICENSE": []byte("new license"), source.Raw + next.Tag + "/THIRD_PARTY_LICENSES.txt": []byte("new third party notices"),
	})
	checked := manager.CheckUpdates(t.Context())
	if !checked["yt-dlp"].Available || checked["gallery-dl"].Error == "" {
		t.Fatalf("independent checks: %+v", checked)
	}
	t.Setenv("ASTERODIA_TEST_UPDATE_VERSION", next.Version)
	use, err := manager.AcquireUse(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	waiting := make(chan struct{}, 1)
	manager.onInstallProgress = func(progress InstallProgress) {
		if progress.Phase == "waiting" {
			waiting <- struct{}{}
		}
	}
	finished := make(chan error, 1)
	go func() {
		ok, err := manager.Update(t.Context(), "yt-dlp", "update")
		if !ok && err == nil {
			err = errors.New("update was not successful")
		}
		finished <- err
	}()
	select {
	case <-waiting:
	case err := <-finished:
		use()
		t.Fatalf("update ended before waiting: %v", err)
	case <-time.After(15 * time.Second):
		use()
		t.Fatal("update did not reach commit")
	}
	if active, err := activeEngineBuild(manager.binDir, "yt-dlp"); err != nil || active != old {
		use()
		t.Fatalf("engine changed during active download: %+v %v", active, err)
	}
	use()
	if err = <-finished; err != nil {
		t.Fatalf("update: %v", err)
	}
	restarted, _ := NewManager(manager.binDir, nil)
	build, err := activeEngineBuild(restarted.binDir, "yt-dlp")
	if err != nil || build.SHA256 != next.SHA256 {
		t.Fatalf("restart: %+v %v", build, err)
	}
	states, err := restarted.Status(t.Context())
	if err != nil || !states["yt-dlp"].Installed || !states["yt-dlp"].CanRollback || *states["yt-dlp"].Version != next.Version {
		t.Fatalf("updated status: %+v %v", states, err)
	}
	if ok, err := restarted.Install(t.Context(), "yt-dlp", "reuse"); err != nil || !ok {
		t.Fatalf("install did not reuse updated engine: %v", err)
	}
	found := false
	for _, notice := range restarted.Licenses() {
		if notice.Name == "yt-dlp" && strings.Contains(notice.Text, "new third party notices") && strings.HasPrefix(notice.Version, next.Version) {
			found = true
		}
	}
	if !found {
		t.Fatal("installed notices unavailable offline")
	}
	// No network remains available; rollback must use the verified local build.
	http.DefaultTransport = releaseTransport(func(*http.Request) (*http.Response, error) { return nil, errors.New("offline") })
	t.Setenv("ASTERODIA_TEST_UPDATE_VERSION", old.Version)
	if ok, err := restarted.Rollback(t.Context(), "yt-dlp", "rollback"); err != nil || !ok {
		t.Fatalf("rollback: %v", err)
	}
	build, err = activeEngineBuild(restarted.binDir, "yt-dlp")
	if err != nil || build.SHA256 != old.SHA256 {
		t.Fatalf("restored: %+v %v", build, err)
	}
	if err = os.WriteFile(filepath.Join(restarted.binDir, "yt-dlp.exe"), []byte("MZtampered"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = activeEngineBuild(restarted.binDir, "yt-dlp"); err == nil {
		t.Fatal("tampered updated engine accepted")
	}
	states, err = restarted.Status(t.Context())
	if err != nil || states["yt-dlp"].Installed || !states["yt-dlp"].CanRollback {
		t.Fatalf("broken binary hid recovery: %+v %v", states["yt-dlp"], err)
	}
	t.Setenv("ASTERODIA_TEST_UPDATE_VERSION", next.Version)
	if ok, err := restarted.Rollback(t.Context(), "yt-dlp", "repair"); err != nil || !ok {
		t.Fatalf("offline recovery of broken binary: %v", err)
	}
}

func TestEngineUpdateRejectsBadPayloadWithoutChangingCurrent(t *testing.T) {
	manager, old, _ := fixtureManager(t)
	next := fixtureBuild("yt-dlp", "2026.12.06", []byte("MZexpected"))
	manager.updates = map[string]engineBuild{"yt-dlp": next}
	mockReleaseHTTP(t, map[string][]byte{next.URL: []byte("MZtampered")})
	if ok, err := manager.Update(t.Context(), "yt-dlp", "bad"); ok || err == nil {
		t.Fatal("bad payload accepted")
	}
	active, err := activeEngineBuild(manager.binDir, "yt-dlp")
	if err != nil || active != old {
		t.Fatalf("old build was changed: %+v %v", active, err)
	}
}

func TestInterruptedEngineCommitAcceptsOnlyRecordedBuilds(t *testing.T) {
	manager, old, _ := fixtureManager(t)
	next := fixtureBuild("yt-dlp", "2026.12.06", []byte("MZnext"))
	if err := saveEngineState(manager.binDir, "yt-dlp", engineBuildState{Current: next, Previous: &old}); err != nil {
		t.Fatal(err)
	}
	active, err := activeEngineBuild(manager.binDir, "yt-dlp")
	if err != nil || active != old {
		t.Fatalf("interrupted commit lost old binary: %+v %v", active, err)
	}
	if err = os.WriteFile(filepath.Join(manager.binDir, "yt-dlp.exe"), []byte("MZnext"), 0600); err != nil {
		t.Fatal(err)
	}
	active, err = activeEngineBuild(manager.binDir, "yt-dlp")
	if err != nil || active != next {
		t.Fatalf("committed binary unavailable: %+v %v", active, err)
	}
	if err = os.WriteFile(filepath.Join(updateDirectory(manager.binDir, "yt-dlp"), "state.json"), []byte(`{"current":{"version":"../evil"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = activeEngineBuild(manager.binDir, "yt-dlp"); err == nil {
		t.Fatal("invalid installation receipt accepted")
	}
}

func TestEngineCommitRestoresReceiptWhenWindowsReplacementFails(t *testing.T) {
	manager, old, _ := fixtureManager(t)
	data := []byte("MZnext")
	next := fixtureBuild("yt-dlp", "2026.12.06", data)
	candidate := filepath.Join(t.TempDir(), "yt-dlp.exe")
	if err := os.WriteFile(candidate, data, 0600); err != nil {
		t.Fatal(err)
	}
	locked, err := os.Open(filepath.Join(manager.binDir, "yt-dlp.exe"))
	if err != nil {
		t.Fatal(err)
	}
	defer locked.Close()
	if err = manager.commitEngineBuild("yt-dlp", next, candidate, false); err == nil {
		t.Fatal("expected Windows sharing violation")
	}
	state, err := loadEngineState(manager.binDir, "yt-dlp")
	if err != nil || state.Current != old || state.Previous != nil {
		t.Fatalf("failed replacement changed receipt: %+v %v", state, err)
	}
	if active, err := activeEngineBuild(manager.binDir, "yt-dlp"); err != nil || active != old {
		t.Fatalf("failed replacement changed binary: %+v %v", active, err)
	}
}

func TestEngineOfficialUpdates(t *testing.T) {
	if os.Getenv("ASTERODIA_LIVE_ENGINE_UPDATES") != "1" {
		t.Skip("opt-in official release smoke test")
	}
	for _, name := range []string{"yt-dlp", "gallery-dl"} {
		t.Run(name, func(t *testing.T) {
			manager, _ := NewManager(t.TempDir(), nil)
			if ok, err := manager.Update(t.Context(), name, "official-smoke"); err != nil || !ok {
				t.Fatalf("official update: %v", err)
			}
			states, err := manager.Status(t.Context())
			if err != nil || !states[name].Installed {
				t.Fatalf("official status: %+v %v", states[name], err)
			}
			t.Logf("official %s %s verified and executed", name, *states[name].Version)
		})
	}
}

func TestEngineUsageWaitsForEntireOperationAndCancellation(t *testing.T) {
	manager, _, _ := fixtureManager(t)
	use, err := manager.AcquireUse(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	waiting := make(chan error, 1)
	go func() {
		release, err := usageFor(manager.binDir).acquire(ctx, true)
		if release != nil {
			release()
		}
		waiting <- err
	}()
	select {
	case <-waiting:
		t.Fatal("replacement did not wait for active work")
	case <-time.After(30 * time.Millisecond):
	}
	// Nested engine calls by active downloads must not deadlock on an updater.
	nested, err := acquireProcessUse(t.Context(), filepath.Join(manager.binDir, "yt-dlp.exe"))
	if err != nil {
		t.Fatal(err)
	}
	nested()
	cancel()
	if err = <-waiting; !errors.Is(err, context.Canceled) {
		t.Fatalf("waiting cancellation: %v", err)
	}
	use()
	exclusive, err := usageFor(manager.binDir).acquire(t.Context(), true)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel = context.WithCancel(t.Context())
	cancel()
	if _, err = manager.AcquireUse(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("new use while committing: %v", err)
	}
	exclusive()
}
