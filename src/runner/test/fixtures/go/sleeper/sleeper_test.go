package sleeper

import (
	"testing"
	"time"
)

func TestSleep(t *testing.T) {
	time.Sleep(10 * time.Minute)
}
