//go:build devprofiling && !production

package main

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/wailsapp/wails/v3/pkg/application"
)

func TestTaggedBuildRequiresExplicitProfilingSession(t *testing.T) {
	t.Setenv("ASTERODIA_PROFILE_SESSION", "")
	options := application.Options{Windows: application.WindowsOptions{WebviewUserDataPath: "normal-profile"}}
	close, err := configureDevProfile(&options)
	if err != nil {
		t.Fatal(err)
	}
	close()
	if options.Windows.WebviewUserDataPath != "normal-profile" || len(options.Windows.AdditionalBrowserArgs) != 0 {
		t.Fatal("tag alone enabled debugging")
	}
}

func TestTaggedBuildConnectsOnlyTheIsolatedLauncherSession(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows WebView2 adapter")
	}
	// Match the launcher's canonical path even when Windows TEMP uses an 8.3 alias.
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	directory := filepath.Join(base, ".test-data", "performance", "capture-adapter")
	if err := os.MkdirAll(directory, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(directory, "request.json"), []byte(`{"protocol":"asterodia-devprofile-v1","sessionId":"00000000-0000-4000-8000-000000000001"}`), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ASTERODIA_PROFILE_SESSION", directory)
	options := application.Options{Windows: application.WindowsOptions{WebviewUserDataPath: "normal-profile", AdditionalBrowserArgs: []string{"--existing"}}}
	close, err := configureDevProfile(&options)
	if err != nil {
		t.Fatal(err)
	}
	defer close()
	if options.Windows.WebviewUserDataPath != filepath.Join(directory, "webview") {
		t.Fatal(options.Windows.WebviewUserDataPath)
	}
	args := options.Windows.AdditionalBrowserArgs
	if len(args) != 3 || args[0] != "--existing" || args[1] != "--remote-debugging-address=127.0.0.1" || args[2] != "--remote-debugging-port=0" {
		t.Fatal(args)
	}
}
