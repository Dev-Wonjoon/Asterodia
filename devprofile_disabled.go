//go:build !devprofiling || production

package main

import "github.com/wailsapp/wails/v3/pkg/application"

// Production does not import the capture module or inspect its activation settings.
func configureDevProfile(_ *application.Options) (func(), error) {
	return func() {}, nil
}
