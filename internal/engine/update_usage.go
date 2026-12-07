package engine

import (
	"context"
	"path/filepath"
	"strings"
	"sync"
)

// A download holds a lease through discovery and transfer. Individual processes
// also take a lease, covering cookie exports and import discovery outside jobs.
type engineUsage struct {
	sync.Mutex
	active   int
	updating bool
	changed  chan struct{}
}

var engineUsages sync.Map

func usageFor(root string) *engineUsage {
	value, _ := engineUsages.LoadOrStore(strings.ToLower(filepath.Clean(root)), &engineUsage{changed: make(chan struct{})})
	return value.(*engineUsage)
}

func (usage *engineUsage) signal() { close(usage.changed); usage.changed = make(chan struct{}) }

func (usage *engineUsage) acquire(ctx context.Context, exclusive bool) (func(), error) {
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		usage.Lock()
		if !usage.updating && (!exclusive || usage.active == 0) {
			if exclusive {
				usage.updating = true
			} else {
				usage.active++
			}
			usage.Unlock()
			return func() {
				usage.Lock()
				if exclusive {
					usage.updating = false
				} else {
					usage.active--
				}
				usage.signal()
				usage.Unlock()
			}, nil
		}
		changed := usage.changed
		usage.Unlock()
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-changed:
		}
	}
}

// AcquireUse keeps the managed download engines stable until release is called.
//
//wails:ignore
func (m *Manager) AcquireUse(ctx context.Context) (func(), error) {
	return usageFor(m.binDir).acquire(ctx, false)
}

func acquireProcessUse(ctx context.Context, executable string) (func(), error) {
	name := strings.TrimSuffix(strings.ToLower(filepath.Base(executable)), ".exe")
	if name != "yt-dlp" && name != "gallery-dl" {
		return func() {}, nil
	}
	return usageFor(filepath.Dir(executable)).acquire(ctx, false)
}
