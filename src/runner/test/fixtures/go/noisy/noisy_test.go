package noisy

import (
	"fmt"
	"strings"
	"testing"
)

func TestNoisy(t *testing.T) {
	line := strings.Repeat("x", 99) + "\n"
	for i := 0; i < noisyBytes/100; i++ {
		fmt.Print(line)
	}
	t.Fatal("TAIL-MARKER-FAIL")
}
