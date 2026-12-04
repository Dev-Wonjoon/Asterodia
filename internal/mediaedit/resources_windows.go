package mediaedit

import (
	"os"
	"path/filepath"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var memoryStatusProc = windows.NewLazySystemDLL("kernel32.dll").NewProc("GlobalMemoryStatusEx")
var diskSpaceProc = windows.NewLazySystemDLL("kernel32.dll").NewProc("GetDiskFreeSpaceExW")
var systemTimesProc = windows.NewLazySystemDLL("kernel32.dll").NewProc("GetSystemTimes")
var systemCPUSampler cpuSampler

type cpuTimes struct{ idle, kernel, user uint64 }

type cpuSampler struct {
	mu          sync.Mutex
	previous    cpuTimes
	sampledAt   time.Time
	initialized bool
	percent     float64
	known       bool
}

func cpuUsage(previous, current cpuTimes) (float64, bool) {
	if current.idle < previous.idle || current.kernel < previous.kernel || current.user < previous.user {
		return 0, false
	}
	// GetSystemTimes includes idle time in kernel time.
	total := float64(current.kernel-previous.kernel) + float64(current.user-previous.user)
	idle := float64(current.idle - previous.idle)
	if total <= 0 || idle > total {
		return 0, false
	}
	return (1 - idle/total) * 100, true
}

func (s *cpuSampler) sample(at time.Time, read func() (cpuTimes, bool)) (float64, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	// Reuse a recent reading across clients instead of taking tiny intervals.
	if !s.sampledAt.IsZero() && at.Sub(s.sampledAt) < 250*time.Millisecond {
		return s.percent, s.known
	}
	current, ok := read()
	s.percent, s.known = 0, false
	if ok && s.initialized {
		s.percent, s.known = cpuUsage(s.previous, current)
	}
	s.previous, s.initialized, s.sampledAt = current, ok, at
	return s.percent, s.known
}

func readCPUTimes() (cpuTimes, bool) {
	var idle, kernel, user windows.Filetime
	ok, _, _ := systemTimesProc.Call(uintptr(unsafe.Pointer(&idle)), uintptr(unsafe.Pointer(&kernel)), uintptr(unsafe.Pointer(&user)))
	ticks := func(v windows.Filetime) uint64 { return uint64(v.HighDateTime)<<32 | uint64(v.LowDateTime) }
	return cpuTimes{ticks(idle), ticks(kernel), ticks(user)}, ok != 0
}

func systemCPUUsage() (float64, bool) { return systemCPUSampler.sample(time.Now(), readCPUTimes) }

func systemResources(path string) (available, total, disk uint64, memoryKnown, diskKnown bool) {
	var m struct {
		Length, Load                                                                     uint32
		TotalPhys, AvailPhys, TotalPage, AvailPage, TotalVirtual, AvailVirtual, Extended uint64
	}
	m.Length = uint32(unsafe.Sizeof(m))
	ok, _, _ := memoryStatusProc.Call(uintptr(unsafe.Pointer(&m)))
	available, total, memoryKnown = m.AvailPhys, m.TotalPhys, ok != 0
	for filepath.IsAbs(path) {
		if _, err := os.Stat(path); err == nil {
			break
		}
		parent := filepath.Dir(path)
		if parent == path {
			break
		}
		path = parent
	}
	if p, err := windows.UTF16PtrFromString(path); err == nil && filepath.IsAbs(path) {
		var totalBytes, totalFree uint64
		ok, _, _ = diskSpaceProc.Call(uintptr(unsafe.Pointer(p)), uintptr(unsafe.Pointer(&disk)), uintptr(unsafe.Pointer(&totalBytes)), uintptr(unsafe.Pointer(&totalFree)))
		diskKnown = ok != 0
	}
	return
}
