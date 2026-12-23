package forkbomb

import (
	"os"
	"os/exec"
	"testing"
	"time"
)

func TestMain(m *testing.M) {
	if os.Getenv("OPENCI_FORKBOMB_CHILD") == "1" {
		time.Sleep(10 * time.Minute)
		return
	}
	os.Exit(m.Run())
}

func TestFork(t *testing.T) {
	for i := 0; i < 3000; i++ {
		cmd := exec.Command(os.Args[0])
		cmd.Env = append(os.Environ(), "OPENCI_FORKBOMB_CHILD=1")
		if err := cmd.Start(); err != nil {
			t.Fatalf("NPROC-LIMIT-HIT after %d children: %v", i, err)
		}
	}
}
