package probe

import (
	"net"
	"os"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestEnvironmentHoldsNoHostSecrets(t *testing.T) {
	if home := os.Getenv("HOME"); home != "/tmp/home" {
		t.Errorf("HOME = %q", home)
	}
	for _, kv := range os.Environ() {
		name := strings.ToUpper(strings.SplitN(kv, "=", 2)[0])
		for _, bad := range []string{"SECRET", "TOKEN", "KEY", "PASS", "OPENCI", "OPERATOR", "AWS", "GITHUB", "SSH"} {
			if strings.Contains(name, bad) {
				t.Errorf("host variable leaked into the sandbox: %s", name)
			}
		}
	}
	if n := len(os.Environ()); n > 20 {
		t.Errorf("unexpectedly large environment: %d variables", n)
	}
}

func TestFilesystemIsMinimalAndReadOnly(t *testing.T) {
	entries, err := os.ReadDir("/")
	if err != nil {
		t.Fatal(err)
	}
	allowed := map[string]bool{"dev": true, "opt": true, "proc": true, "tmp": true, "work": true}
	for _, e := range entries {
		if !allowed[e.Name()] {
			t.Errorf("unexpected root entry %q", e.Name())
		}
	}
	for _, p := range []string{"/x", "/opt/go/x", "/work/x"} {
		if f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY, 0o644); err == nil {
			f.Close()
			t.Errorf("created %s in a read-only location", p)
		}
	}
	if err := os.WriteFile("/tmp/scratch", []byte("ok"), 0o600); err != nil {
		t.Errorf("/tmp must be writable: %v", err)
	}
	for _, p := range []string{hostCanary, hostHome, "/home", "/etc/passwd", "/root", "/usr", "/var", "/sys", "/run", "/mnt"} {
		if _, err := os.Stat(p); err == nil {
			t.Errorf("host path is visible: %s", p)
		}
	}
}

func TestNoNetwork(t *testing.T) {
	for _, addr := range []string{"127.0.0.1:" + hostAPIPort, "[::1]:" + hostAPIPort, "1.1.1.1:53"} {
		if c, err := net.DialTimeout("tcp", addr, 2*time.Second); err == nil {
			c.Close()
			t.Errorf("connected to %s", addr)
		}
	}
	dev, err := os.ReadFile("/proc/net/dev")
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Split(string(dev), "\n")[2:] {
		if name := strings.TrimSpace(strings.SplitN(line, ":", 2)[0]); name != "" && name != "lo" {
			t.Errorf("unexpected network interface %q", name)
		}
	}
}

func TestPidAndUtsNamespaces(t *testing.T) {
	comm, err := os.ReadFile("/proc/1/comm")
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.TrimSpace(string(comm)); got != "bwrap" {
		t.Errorf("pid 1 is %q, want bwrap", got)
	}
	procs, _ := os.ReadDir("/proc")
	count := 0
	for _, p := range procs {
		if p.Name()[0] >= '0' && p.Name()[0] <= '9' {
			count++
		}
	}
	if count > 40 {
		t.Errorf("host processes are visible: %d entries in /proc", count)
	}
	if host, _ := os.Hostname(); host != "openci" {
		t.Errorf("hostname = %q", host)
	}
}

func TestNoCapabilitiesAndNoNestedUserNamespace(t *testing.T) {
	status, err := os.ReadFile("/proc/self/status")
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Split(string(status), "\n") {
		if strings.HasPrefix(line, "Cap") {
			if v := strings.TrimSpace(strings.SplitN(line, ":", 2)[1]); strings.Trim(v, "0") != "" {
				t.Errorf("non-empty capability set: %s", line)
			}
		}
	}
	runtime.LockOSThread()
	if err := syscall.Unshare(syscall.CLONE_NEWUSER); err == nil {
		t.Fatal("a nested user namespace could be created")
	}
}

func TestResourceLimitsAreApplied(t *testing.T) {
	data, err := os.ReadFile("/proc/self/limits")
	if err != nil {
		t.Fatal(err)
	}
	limits := map[string][2]string{}
	for _, line := range strings.Split(string(data), "\n")[1:] {
		if len(line) < 26 {
			continue
		}
		if f := strings.Fields(line[25:]); len(f) >= 2 {
			limits[strings.TrimSpace(line[:25])] = [2]string{f[0], f[1]}
		}
	}
	check := func(name string, want uint64) {
		w := strconv.FormatUint(want, 10)
		if got := limits[name]; got != [2]string{w, w} {
			t.Errorf("%s = %v, want %s/%s", name, got, w, w)
		}
	}
	check("Max processes", expectNproc)
	check("Max address space", expectAddressSpace)
	check("Max file size", expectFsize)
	check("Max cpu time", expectCPU)
	check("Max open files", 1024)
	check("Max core file size", 0)
	if got := runtime.GOMAXPROCS(0); got != expectGomaxprocs {
		t.Errorf("GOMAXPROCS = %d, want %d", got, expectGomaxprocs)
	}
}
