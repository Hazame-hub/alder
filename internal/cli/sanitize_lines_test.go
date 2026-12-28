package cli

import "testing"

func TestProblemLinesKeepsTheYAMLLibrarysBreaksOnly(t *testing.T) {
	for in, want := range map[string]string{
		"a.search.yaml: unmarshal errors:\n  line 7: field x not found": "a.search.yaml: unmarshal errors:\n  line 7: field x not found",
		"a.yaml: key \"x\n::set-env name=A::1\"":                        `a.yaml: key "x\x0a::set-env name=A::1"`,
		"plain problem":                                                 "plain problem",
	} {
		if got := problemLines(in); got != want {
			t.Errorf("problemLines(%q) = %q, want %q", in, got, want)
		}
	}
}
