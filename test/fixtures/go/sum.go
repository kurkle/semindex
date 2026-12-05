package sum

import "strings"

// Total adds the values and returns the upper-cased label.
func Total(label string, xs []int) (string, int) {
	n := 0
	for _, x := range xs {
		n += x
	}
	return strings.ToUpper(label), n
}

// Add adds a value to the running sum.
func (s *Sum) Add(x int) {
	s.n += x
	s.log(x)
}

func sumCopy(name string, vals []int) (string, int) {
	total := 0
	for _, v := range vals {
		total += v
	}
	return strings.ToUpper(name), total
}
