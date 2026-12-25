package cli

import (
	"net/http"
	"strings"
	"testing"
)

func TestSearchWritesTheExportOfTheFilter(t *testing.T) {
	s := newStub(t)
	queries := exportStub(s, http.StatusOK, exportedLDIF)
	r := s.run(t, runOpts{}, "search", "(uid=a*)", "--base", "ou=people,dc=example,dc=test", "--scope", "one",
		"--attributes", "uid,cn", "--limit", "5")
	expectCode(t, r, ExitOK)
	if r.stdout != exportedLDIF {
		t.Errorf("stdout is not the export byte for byte:\n%s", r.stdout)
	}
	q := queries()
	if len(q) != 1 || q[0].Get("dn") != "ou=people,dc=example,dc=test" || q[0].Get("scope") != "one" ||
		q[0].Get("filter") != "(uid=a*)" || q[0].Get("attributes") != "uid,cn" || q[0].Get("limit") != "5" {
		t.Errorf("export query = %v", q)
	}
}

func TestSearchNeedsABaseAndALimitInRange(t *testing.T) {
	for _, args := range [][]string{
		{"search", "(uid=a)"},
		{"search", "(uid=a)", "--base", "dc=example,dc=test", "--limit", "0"},
		{"search", "(uid=a)", "--base", "dc=example,dc=test", "--scope", "all"},
	} {
		s := newStub(t)
		r := s.run(t, runOpts{}, args...)
		expectCode(t, r, ExitUsage)
		if len(s.called("POST /api/v1/session")) != 0 {
			t.Errorf("%v connected before refusing", args)
		}
	}
}

func TestGetOfAMissingEntryExitsThree(t *testing.T) {
	s := newStub(t)
	exportStub(s, http.StatusNotFound, `{"error":"not_found","message":"No such entry."}`)
	r := s.run(t, runOpts{}, "get", "uid=nobody,dc=example,dc=test")
	expectCode(t, r, ExitNotApplicable)
	if !strings.Contains(r.stderr, "there is no entry at uid=nobody,dc=example,dc=test") {
		t.Errorf("stderr: %s", r.stderr)
	}
}
