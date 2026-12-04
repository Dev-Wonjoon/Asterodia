package mediaedit

import (
	"math"
	"testing"
	"time"
)

func TestCPUUsage(t *testing.T) {
	previous := cpuTimes{idle: 100, kernel: 200, user: 100}
	for _, tt := range []struct {
		name    string
		current cpuTimes
		percent float64
		known   bool
	}{
		{"mixed", cpuTimes{150, 300, 200}, 75, true},
		{"idle", cpuTimes{300, 400, 100}, 0, true},
		{"busy", cpuTimes{100, 300, 200}, 100, true},
		{"unchanged", previous, 0, false},
		{"reset", cpuTimes{0, 0, 0}, 0, false},
		{"invalid idle", cpuTimes{400, 300, 200}, 0, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			percent, known := cpuUsage(previous, tt.current)
			if known != tt.known || math.Abs(percent-tt.percent) > .001 {
				t.Fatalf("got %v%% known=%v, want %v%% known=%v", percent, known, tt.percent, tt.known)
			}
		})
	}
}

func TestCPUSamplerCachesAndRecoversWithoutBlocking(t *testing.T) {
	var sampler cpuSampler
	at := time.Now()
	counters, available, reads := cpuTimes{100, 200, 100}, true, 0
	read := func() (cpuTimes, bool) { reads++; return counters, available }
	if _, known := sampler.sample(at, read); known {
		t.Fatal("the first sample must not claim a measured percentage")
	}
	counters = cpuTimes{150, 300, 200}
	percent, known := sampler.sample(at.Add(time.Second), read)
	if !known || percent != 75 {
		t.Fatalf("unexpected measured usage %v %v", percent, known)
	}
	percent, known = sampler.sample(at.Add(time.Second+time.Millisecond), read)
	if !known || percent != 75 || reads != 2 {
		t.Fatal("nearby requests should reuse the last reading")
	}
	available = false
	if _, known = sampler.sample(at.Add(2*time.Second), read); known {
		t.Fatal("failed readings must not retain an old known percentage")
	}
	available = true
	if _, known = sampler.sample(at.Add(3*time.Second), read); known {
		t.Fatal("recovery requires a fresh baseline")
	}
	counters = cpuTimes{200, 400, 300}
	if percent, known = sampler.sample(at.Add(4*time.Second), read); !known || percent != 75 {
		t.Fatal("sampling did not recover", percent, known)
	}
}

func TestWindowsCPUTimesAvailable(t *testing.T) {
	value, known := readCPUTimes()
	if !known || value.kernel < value.idle || value.kernel == 0 {
		t.Fatal("Windows CPU counters are unavailable or invalid", value, known)
	}
}
