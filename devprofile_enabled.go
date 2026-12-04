//go:build devprofiling && !production

package main

import (
	"fmt"
	"os"
	"runtime"

	"github.com/Dev-Wonjoon/Asterodia/internal/devprofile"
	"github.com/wailsapp/wails/v3/pkg/application"
)

func configureDevProfile(options *application.Options) (func(), error) {
	directory := os.Getenv("ASTERODIA_PROFILE_SESSION")
	if directory == "" {
		return func() {}, nil
	}
	if runtime.GOOS != "windows" {
		return nil, fmt.Errorf("Performance capture currently requires Windows WebView2")
	}
	session, err := devprofile.Prepare(directory)
	if err != nil {
		return nil, err
	}
	options.Windows.WebviewUserDataPath = session.UserDataPath
	options.Windows.AdditionalBrowserArgs = append(options.Windows.AdditionalBrowserArgs, session.BrowserArgs...)
	return session.Close, nil
}
