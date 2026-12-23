package sub

import "testing"

func TestDouble(t *testing.T) {
	if Double(4) != 8 {
		t.Fatal("Double is broken")
	}
}
