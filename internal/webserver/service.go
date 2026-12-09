package webserver

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"sync"
	"time"

	"github.com/Dev-Wonjoon/Asterodia/internal/api"
	"github.com/Dev-Wonjoon/Asterodia/internal/download"
	"github.com/Dev-Wonjoon/Asterodia/internal/media"
	"github.com/Dev-Wonjoon/Asterodia/internal/mediaedit"
	"github.com/google/uuid"
)

const DefaultAddress = "127.0.0.1:9246"

type Status struct {
	RequireCode bool    `json:"requireCode"`
	PairCode    string  `json:"pairCode,omitempty"`
	CodeExpires int64   `json:"codeExpires,omitempty"`
	Connected   int     `json:"connected"`
	Running     bool    `json:"running"`
	URL         string  `json:"url"`
	Error       *string `json:"error"`
	Editing     bool    `json:"editing"`
	Downloading bool    `json:"downloading"`
}

type Service struct {
	requireCode      bool
	saveRequireCode  func(bool) error
	openAccess       context.Context
	cancelOpenAccess context.CancelFunc
	pairCode         string
	pairExpires      time.Time
	sessions         map[[32]byte]accessSession
	loginLast        time.Time
	loginTokens      float64
	// Serialize starts and stops separately from state reads by active handlers.
	lifecycle          sync.Mutex
	mu                 sync.Mutex
	library            *media.Service
	saveContentFilters func(media.ContentFilters) (media.ContentFilters, error)
	address            string
	server             *http.Server
	handler            http.Handler
	url                string
	lastError          *string
	closed             bool
	generation         uint64
	requests           sync.WaitGroup
	capacity           chan struct{}
	cancel             context.CancelFunc
	editor             *mediaedit.Service
	videoFrames        http.Handler
	thumbnailPriority  http.Handler
	editing            bool
	csrf               string
	editLast           time.Time
	editTokens         float64
	downloader         *download.Service
	downloading        bool
	downloadRuns       sync.Map
}

func NewService(library *media.Service, address string) *Service {
	if address == "" {
		address = DefaultAddress
	}
	s := &Service{library: library, address: address, url: "http://" + address, capacity: make(chan struct{}, 32), requireCode: true}
	s.handler = s.routes()
	return s
}

func (s *Service) snapshot() Status {
	if s.requireCode && s.server != nil && time.Now().After(s.pairExpires) {
		_ = s.rotateCodeLocked()
	}
	for key, session := range s.sessions {
		if time.Now().After(session.expires) {
			session.cancel()
			delete(s.sessions, key)
		}
	}
	expires := int64(0)
	if s.pairCode != "" {
		expires = s.pairExpires.UnixMilli()
	}
	return Status{RequireCode: s.requireCode, PairCode: s.pairCode, CodeExpires: expires, Connected: len(s.sessions), Running: s.server != nil, URL: s.url, Error: s.lastError, Editing: s.editing, Downloading: s.downloading}
}

//wails:ignore
func (s *Service) ConfigureEditor(editor *mediaedit.Service) { s.editor = editor }

//wails:ignore
func (s *Service) ConfigureVideoFrames(handler http.Handler) { s.videoFrames = handler }

//wails:ignore
func (s *Service) ConfigureThumbnailPriority(handler http.Handler) { s.thumbnailPriority = handler }

//wails:ignore
func (s *Service) ConfigureDownloader(downloader *download.Service) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.downloader = downloader
}

func (s *Service) SetDownloading(enabled bool) api.Result {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.downloader == nil {
		return api.Failure("NOT_READY", "다운로드 서비스를 사용할 수 없습니다")
	}
	s.downloading = enabled
	return api.Success(s.snapshot())
}

func (s *Service) SetEditing(enabled bool) api.Result {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.editor == nil {
		return api.Failure("NOT_READY", "편집 서비스를 사용할 수 없습니다")
	}
	s.editing = enabled
	return api.Success(s.snapshot())
}

func (s *Service) Status() api.Result {
	s.mu.Lock()
	defer s.mu.Unlock()
	return api.Success(s.snapshot())
}

func (s *Service) Start() api.Result {
	s.lifecycle.Lock()
	defer s.lifecycle.Unlock()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return api.Failure("NOT_READY", "앱을 종료하고 있습니다")
	}
	if s.server != nil {
		return api.Success(s.snapshot())
	}
	if s.library == nil {
		return api.Failure("NOT_READY", "라이브러리를 사용할 준비가 되지 않았습니다")
	}
	host, _, err := net.SplitHostPort(s.address)
	if err != nil || host != "127.0.0.1" {
		return api.Failure("INVALID_ARGUMENT", "서버는 127.0.0.1에만 연결할 수 있습니다")
	}
	listener, err := net.Listen("tcp4", s.address)
	if err != nil {
		message := fmt.Sprintf("로컬 웹 서버를 시작하지 못했습니다: %v", err)
		s.lastError = &message
		return api.Failure("SERVER_START_FAILED", message)
	}
	if s.requireCode && s.rotateCodeLocked() != nil {
		listener.Close()
		return api.Failure("NOT_READY", "연결 코드를 생성하지 못했습니다")
	}
	s.clearSessionsLocked()
	s.loginTokens = 10
	s.loginLast = time.Now()
	ctx, cancel := context.WithCancel(context.Background())
	s.cancel = cancel
	s.url = "http://" + listener.Addr().String()
	s.lastError = nil
	s.generation++
	generation := s.generation
	server := &http.Server{Handler: http.HandlerFunc(s.serveHTTP), BaseContext: func(net.Listener) context.Context { return ctx }, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16 << 10}
	s.server = server
	s.csrf = uuid.NewString()
	s.editLast = time.Now()
	s.editTokens = 8
	go func() {
		err := server.Serve(listener)
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.generation == generation && s.server == server {
			s.server = nil
			cancel()
			if err != nil && !errors.Is(err, http.ErrServerClosed) {
				message := "로컬 웹 서버 연결이 종료됐습니다"
				s.lastError = &message
			}
		}
	}()
	return api.Success(s.snapshot())
}

func (s *Service) Stop() api.Result {
	s.lifecycle.Lock()
	defer s.lifecycle.Unlock()
	s.mu.Lock()
	server := s.server
	s.server = nil
	s.editing = false
	s.clearSessionsLocked()
	s.sessions = nil
	s.pairCode = ""
	s.pairExpires = time.Time{}
	s.downloading = false
	s.generation++
	cancel := s.cancel
	s.cancel = nil
	s.mu.Unlock()
	// No new requests can register while server is nil. Keep Start serialized
	// until they finish, but let existing handlers acquire mu during shutdown.
	if cancel != nil {
		cancel()
	}
	if server != nil {
		_ = server.Close()
	}
	s.requests.Wait()
	s.mu.Lock()
	status := s.snapshot()
	s.mu.Unlock()
	return api.Success(status)
}

//wails:ignore
func (s *Service) Close() {
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	s.Stop()
}
