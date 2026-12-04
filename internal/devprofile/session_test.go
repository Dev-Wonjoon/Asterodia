//go:build devprofiling && !production

package devprofile

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func testDirectory(t *testing.T) string {
	t.Helper()
	// Windows runners may expose TEMP through an 8.3 alias. Use its real
	// path so the fixture satisfies the same no-redirection rule as the launcher.
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	directory := filepath.Join(base, ".test-data", "performance", "capture-test")
	if err := os.MkdirAll(directory, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(directory, "request.json"), []byte(`{"protocol":"asterodia-devprofile-v1","sessionId":"00000000-0000-4000-8000-000000000001"}`), 0600); err != nil {
		t.Fatal(err)
	}
	return directory
}

func TestPrepareRequiresLauncherAndIsolatesBrowserData(t *testing.T) {
	directory := testDirectory(t)
	session, err := Prepare(directory)
	if err != nil {
		t.Fatal(err)
	}
	if session.UserDataPath != filepath.Join(directory, "webview") {
		t.Fatal(session.UserDataPath)
	}
	if len(session.BrowserArgs) != 2 || session.BrowserArgs[0] != "--remote-debugging-address=127.0.0.1" || session.BrowserArgs[1] != "--remote-debugging-port=0" {
		t.Fatal(session.BrowserArgs)
	}
	var value manifest
	data, err := os.ReadFile(filepath.Join(directory, "session.json"))
	if err != nil || json.Unmarshal(data, &value) != nil || value.PID != os.Getpid() || value.SessionID != session.id {
		t.Fatal(string(data), err)
	}
	session.Close()
	if _, err = os.Stat(filepath.Join(directory, "session.json")); !os.IsNotExist(err) {
		t.Fatal("session registration remained", err)
	}
	if _, err = os.Stat(session.UserDataPath); err != nil {
		t.Fatal("cleanup removed browser data", err)
	}
}

func TestPrepareRejectsUnsafeDirectoriesAndMissingOrInvalidRequests(t *testing.T) {
	for _, directory := range []string{"relative", t.TempDir(), filepath.VolumeName(t.TempDir()) + string(filepath.Separator)} {
		if _, err := Prepare(directory); err == nil {
			t.Fatal("accepted unsafe directory", directory)
		}
	}
	directory := testDirectory(t)
	if err := os.Remove(filepath.Join(directory, "request.json")); err != nil {
		t.Fatal(err)
	}
	if _, err := Prepare(directory); err == nil {
		t.Fatal("accepted a missing launcher request")
	}
	for _, value := range []string{`{`, `{"protocol":"other","sessionId":"00000000-0000-4000-8000-000000000001"}`, `{"protocol":"asterodia-devprofile-v1","sessionId":"../outside"}`} {
		if err := os.WriteFile(filepath.Join(directory, "request.json"), []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := Prepare(directory); err == nil {
			t.Fatal("accepted invalid request", value)
		}
	}
}

func TestCleanupDoesNotRemoveAnotherRegistration(t *testing.T) {
	directory := testDirectory(t)
	session, err := Prepare(directory)
	if err != nil {
		t.Fatal(err)
	}
	value := manifest{Protocol: protocol, PID: os.Getpid() + 1, SessionID: session.id}
	data, _ := json.Marshal(value)
	if err = os.WriteFile(filepath.Join(directory, "session.json"), data, 0600); err != nil {
		t.Fatal(err)
	}
	session.Close()
	if _, err = os.Stat(filepath.Join(directory, "session.json")); err != nil {
		t.Fatal("removed another process registration", err)
	}
}
