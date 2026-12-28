package filter

import (
	"strings"
	"testing"
)

// BUG-15 of the 2026-12-24 review: the suggestion in the error for a filter
// without parentheses was not always a filter. It is offered only when it
// parses.
func TestTheParenthesesSuggestionIsAlwaysAFilter(t *testing.T) {
	if _, err := Parse("cn=a*"); err == nil || !strings.Contains(err.Error(), "e.g. (cn=a*)") {
		t.Errorf("a plain item: %v, want the wrapped form suggested", err)
	}
	for _, in := range []string{"cn=a*)(uid=*", "uid=*)", "cn=a*)(|(uid=*"} {
		_, err := Parse(in)
		if err == nil {
			t.Fatalf("%q parsed", in)
		}
		if strings.Contains(err.Error(), "e.g.") {
			t.Errorf("%q: %v suggests a form that does not parse", in, err)
		}
		if !strings.Contains(err.Error(), "(&...)") {
			t.Errorf("%q: %v does not say how to combine filters", in, err)
		}
	}
}
