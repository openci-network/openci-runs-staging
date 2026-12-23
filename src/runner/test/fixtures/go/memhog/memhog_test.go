package memhog

import (
	"testing"
	"time"
)

func TestHog(t *testing.T) {
	var keep [][]byte
	for i := 0; i < 48; i++ {
		b := make([]byte, 64<<20)
		for j := 0; j < len(b); j += 4096 {
			b[j] = 1
		}
		keep = append(keep, b)
		time.Sleep(60 * time.Millisecond)
	}
	if len(keep) == 0 {
		t.Fatal("unreachable")
	}
}
