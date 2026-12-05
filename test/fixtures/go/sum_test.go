package sum

import "testing"

func TestTotal(t *testing.T) {
	if _, n := Total("a", []int{1, 2}); n != 3 {
		t.Fatal(n)
	}
}
