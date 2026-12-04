//go:build devprofiling && !production

// Package devprofile configures a short-lived, isolated profiling session.
// It is intentionally absent from production builds, even if devprofiling is set.
package devprofile

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const protocol = "asterodia-devprofile-v1"

var sessionID = regexp.MustCompile(`^[a-zA-Z0-9-]{16,64}$`)

type manifest struct {
	Protocol     string    `json:"protocol"`
	SessionID    string    `json:"sessionId"`
	PID          int       `json:"pid"`
	UserDataPath string    `json:"userDataPath"`
	CreatedAt    time.Time `json:"createdAt"`
}

type Session struct {
	UserDataPath string
	BrowserArgs  []string
	path         string
	id           string
}

func Prepare(directory string) (*Session, error) {
	if !filepath.IsAbs(directory) {
		return nil, fmt.Errorf("profiling session directory must be absolute")
	}
	directory = filepath.Clean(directory)
	if !strings.HasPrefix(filepath.Base(directory), "capture-") || filepath.Base(filepath.Dir(directory)) != "performance" || filepath.Base(filepath.Dir(filepath.Dir(directory))) != ".test-data" {
		return nil, fmt.Errorf("profiling requires an isolated .test-data/performance/capture-* directory")
	}
	actual, err := filepath.EvalSymlinks(directory)
	if err != nil {
		return nil, fmt.Errorf("profiling directory must exist without path redirection: %w", err)
	}
	if !strings.EqualFold(actual, directory) {
		return nil, fmt.Errorf("profiling directory must not redirect")
	}
	var request manifest
	root, err := os.OpenRoot(directory)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	input, err := root.Open("request.json")
	if err != nil {
		return nil, fmt.Errorf("profiling launcher request: %w", err)
	}
	data, err := io.ReadAll(io.LimitReader(input, 16385))
	_ = input.Close()
	if err != nil {
		return nil, err
	}
	if len(data) > 16384 {
		return nil, fmt.Errorf("profiling launcher request is too large")
	}
	if json.Unmarshal(data, &request) != nil || request.Protocol != protocol || !sessionID.MatchString(request.SessionID) {
		return nil, fmt.Errorf("invalid profiling launcher request")
	}
	profile := filepath.Join(directory, "webview")
	if err = os.Mkdir(profile, 0700); err != nil && !os.IsExist(err) {
		return nil, err
	}
	if info, err := os.Lstat(profile); err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("profiling browser data must be an isolated directory")
	}
	actual, err = filepath.EvalSymlinks(profile)
	if err != nil || !strings.EqualFold(actual, profile) {
		return nil, fmt.Errorf("profiling browser data must not redirect outside the session")
	}
	value := manifest{Protocol: protocol, SessionID: request.SessionID, PID: os.Getpid(), UserDataPath: profile, CreatedAt: time.Now().UTC()}
	data, err = json.Marshal(value)
	if err != nil {
		return nil, err
	}
	path := filepath.Join(directory, "session.json")
	temporary := path + fmt.Sprintf(".%d.tmp", os.Getpid())
	output, err := os.OpenFile(temporary, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return nil, err
	}
	_, err = output.Write(data)
	if closeErr := output.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		_ = os.Remove(temporary)
		return nil, err
	}
	if err = os.Rename(temporary, path); err != nil {
		_ = os.Remove(temporary)
		return nil, err
	}
	return &Session{UserDataPath: profile, BrowserArgs: []string{"--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0"}, path: path, id: request.SessionID}, nil
}

func (s *Session) Close() {
	data, err := os.ReadFile(s.path)
	var value manifest
	if err == nil && json.Unmarshal(data, &value) == nil && value.PID == os.Getpid() && value.SessionID == s.id {
		_ = os.Remove(s.path)
	}
}
