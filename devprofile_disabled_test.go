//go:build !devprofiling || production

package main

import (
	"github.com/wailsapp/wails/v3/pkg/application"
	"testing"
)

func TestProfilingCannotBeActivatedWithoutItsDevelopmentBuild(t *testing.T) {
	t.Setenv("ASTERODIA_PROFILE_SESSION", t.TempDir())
	options := application.Options{Windows: application.WindowsOptions{WebviewUserDataPath: "normal-profile", AdditionalBrowserArgs: []string{"--existing-argument"}}}
	close, err := configureDevProfile(&options)
	if err != nil {
		t.Fatal(err)
	}
	close()
	if options.Windows.WebviewUserDataPath != "normal-profile" || len(options.Windows.AdditionalBrowserArgs) != 1 || options.Windows.AdditionalBrowserArgs[0] != "--existing-argument" {
		t.Fatal("disabled adapter enabled profiling")
	}
}
