package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// exportedEntries is an export with its header and trailer, the attributes
// in the order a server happened to send them.
const exportedEntries = `# Exported by Alder
# base:  ou=people,dc=example,dc=test
# The entry count and any truncation warning are at the end of this
# file: they are not known until the export finishes, and a file that
# ends with them is one you can tell arrived whole.

version: 1

dn: uid=alice,ou=people,dc=example,dc=test
uid: alice
mail: alice@example.test
cn: Alice
objectClass: top
objectClass: inetOrgPerson

# 1 entry
# This export is complete.
`

func TestSearchWritesPlainLDIFInAStableOrder(t *testing.T) {
	s := newStub(t)
	queries := exportStub(s, http.StatusOK, exportedEntries)
	r := s.run(t, runOpts{}, "search", "(uid=a*)", "--base", "ou=people,dc=example,dc=test", "--scope", "one",
		"--attributes", "uid,cn", "--limit", "5")
	expectCode(t, r, ExitOK)
	want := "dn: uid=alice,ou=people,dc=example,dc=test\n" +
		"objectClass: top\nobjectClass: inetOrgPerson\n" +
		"uid: alice\ncn: Alice\nmail: alice@example.test\n"
	if r.stdout != want {
		t.Errorf("stdout:\n%s\nwant:\n%s", r.stdout, want)
	}
	q := queries()
	if len(q) != 1 || q[0].Get("dn") != "ou=people,dc=example,dc=test" || q[0].Get("scope") != "one" ||
		q[0].Get("filter") != "(uid=a*)" || q[0].Get("attributes") != "uid,cn" || q[0].Get("limit") != "5" {
		t.Errorf("export query = %v", q)
	}
}

func TestGetWithoutAttributesOrdersByName(t *testing.T) {
	s := newStub(t)
	exportStub(s, http.StatusOK, exportedEntries)
	r := s.run(t, runOpts{}, "get", "uid=alice,ou=people,dc=example,dc=test")
	expectCode(t, r, ExitOK)
	want := "dn: uid=alice,ou=people,dc=example,dc=test\n" +
		"objectClass: top\nobjectClass: inetOrgPerson\n" +
		"cn: Alice\nmail: alice@example.test\nuid: alice\n"
	if r.stdout != want {
		t.Errorf("stdout:\n%s\nwant:\n%s", r.stdout, want)
	}
	if strings.Contains(r.stdout, "#") {
		t.Errorf("a comment was written without --comments:\n%s", r.stdout)
	}
}

func TestSearchWithCommentsIsTheExportByteForByte(t *testing.T) {
	s := newStub(t)
	exportStub(s, http.StatusOK, exportedLDIF)
	r := s.run(t, runOpts{}, "search", "(uid=a*)", "--base", "ou=people,dc=example,dc=test", "--comments")
	expectCode(t, r, ExitOK)
	if r.stdout != exportedLDIF {
		t.Errorf("stdout is not the export byte for byte:\n%s", r.stdout)
	}
	r = s.run(t, runOpts{}, "search", "(uid=a*)", "--base", "ou=people,dc=example,dc=test", "--comments", "--json")
	expectCode(t, r, ExitUsage)
}

func TestSearchNeedsABaseAndALimitInRange(t *testing.T) {
	for _, args := range [][]string{
		{"search", "(uid=a)"},
		{"search", "(uid=a)", "--base", "dc=example,dc=test", "--limit", "0"},
		{"search", "(uid=a)", "--base", "dc=example,dc=test", "--scope", "all"},
		{"get", "dc=example,dc=test", "--force"},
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

// A get's refusal names the entry it read, not a search.
func TestGetRefusalNamesTheEntry(t *testing.T) {
	s := newStub(t)
	exportStub(s, http.StatusBadRequest, `{"error":"bad_request","message":"Not a DN."}`)
	s.reply("POST /api/v1/search", http.StatusBadRequest, `{"error":"bad_request","message":"Not a DN."}`)
	r := s.run(t, runOpts{}, "get", "bad dn")
	expectCode(t, r, ExitFailed)
	if !strings.Contains(r.stderr, "reading the entry bad dn") || strings.Contains(r.stderr, "search") {
		t.Errorf("stderr: %s", r.stderr)
	}
}

// searchStub answers POST /search: for the existence check (the base alone,
// no attributes) whether the base exists, and for anything else what
// filtered says.
func searchStub(s *stub, baseExists bool, filtered string) {
	s.on("POST /api/v1/search", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Scope      string   `json:"scope"`
			Attributes []string `json:"attributes"`
		}
		body, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(body, &req)
		w.Header().Set("Content-Type", "application/json")
		check := req.Scope == "base" && len(req.Attributes) == 1 && req.Attributes[0] == "1.1"
		switch {
		case check && baseExists:
			_, _ = io.WriteString(w, `{"entries":[{"dn":"ou=people,dc=example,dc=test"}]}`)
		case check:
			_, _ = io.WriteString(w, `{"entries":[]}`)
		default:
			_, _ = io.WriteString(w, filtered)
		}
	})
}

// The servers disagree on a search below a base that is not there: OpenLDAP
// answers noSuchObject, 389 DS an empty result. alder search answers both
// the same: exit 3, naming the base.
func TestSearchBelowAMissingBaseExitsThreeOnEitherServer(t *testing.T) {
	t.Run("not found", func(t *testing.T) {
		s := newStub(t)
		exportStub(s, http.StatusNotFound, `{"error":"not_found","message":"No such entry."}`)
		r := s.run(t, runOpts{}, "search", "(objectClass=*)", "--base", "ou=nope,dc=example,dc=test")
		expectCode(t, r, ExitNotApplicable)
		if !strings.Contains(r.stderr, "there is no entry at ou=nope,dc=example,dc=test") {
			t.Errorf("stderr: %s", r.stderr)
		}
	})
	t.Run("empty result", func(t *testing.T) {
		s := newStub(t)
		exportStub(s, http.StatusBadRequest, `{"error":"bad_request","message":"Nothing matched."}`)
		searchStub(s, false, `{"entries":[]}`)
		r := s.run(t, runOpts{}, "search", "(objectClass=*)", "--base", "ou=nope,dc=example,dc=test")
		expectCode(t, r, ExitNotApplicable)
		if !strings.Contains(r.stderr, "there is no entry at ou=nope,dc=example,dc=test") {
			t.Errorf("stderr: %s", r.stderr)
		}
	})
	t.Run("json, empty result", func(t *testing.T) {
		s := newStub(t)
		searchStub(s, false, `{"entries":[]}`)
		r := s.run(t, runOpts{}, "search", "(objectClass=*)", "--base", "ou=nope,dc=example,dc=test", "--json")
		expectCode(t, r, ExitNotApplicable)
		oneJSONDocument(t, r.stdout)
	})
	t.Run("an existing base that holds no match", func(t *testing.T) {
		s := newStub(t)
		exportStub(s, http.StatusBadRequest, `{"error":"bad_request","message":"Nothing matched."}`)
		searchStub(s, true, `{"entries":[]}`)
		r := s.run(t, runOpts{}, "search", "(uid=zz)", "--base", "ou=people,dc=example,dc=test")
		expectCode(t, r, ExitOK)
		if !strings.Contains(r.stderr, "matched no entry") || r.stdout != "" {
			t.Errorf("stdout %q stderr %q", r.stdout, r.stderr)
		}
	})
}

const searchedEntry = `{"entries":[{"dn":"uid=alice,ou=people,dc=example,dc=test","attributes":[
 {"name":"cn","kind":{"syntax":"1.3.6.1.4.1.1466.115.121.1.15","description":"common name"},"values":[{"text":"Alice"}]},
 {"name":"jpegPhoto","kind":{},"values":[{"base64":"/9j/","size":3}]},
 {"name":"userPassword","kind":{},"values":[],"withheld":true,"valueCount":1}
]}]}`

func TestGetJSONIsOneCompactEntry(t *testing.T) {
	s := newStub(t)
	searchStub(s, true, searchedEntry)
	r := s.run(t, runOpts{}, "get", "uid=alice,ou=people,dc=example,dc=test", "--json", "--attributes", "cn,jpegPhoto,mial")
	expectCode(t, r, ExitOK)
	want := `{"dn":"uid=alice,ou=people,dc=example,dc=test","attributes":{"cn":["Alice"],"jpegPhoto":["/9j/"]},` +
		`"base64":["jpegPhoto"],"withheld":["userPassword"]}` + "\n"
	if r.stdout != want {
		t.Errorf("stdout:\n%s\nwant:\n%s", r.stdout, want)
	}
	if !strings.Contains(r.stderr, "has no mial") {
		t.Errorf("a misspelt attribute was not said: %q", r.stderr)
	}
}

func TestSearchJSONIsAnArrayOfCompactEntries(t *testing.T) {
	s := newStub(t)
	searchStub(s, true, searchedEntry)
	r := s.run(t, runOpts{}, "search", "(uid=alice)", "--base", "ou=people,dc=example,dc=test", "--json")
	expectCode(t, r, ExitOK)
	var got []readEntry
	if err := json.Unmarshal([]byte(r.stdout), &got); err != nil || len(got) != 1 {
		t.Fatalf("stdout %q: %v", r.stdout, err)
	}
	if got[0].Attributes["cn"][0] != "Alice" || strings.Contains(r.stdout, "syntax") {
		t.Errorf("stdout: %s", r.stdout)
	}
}

func TestGetWritesAnOutputFileOnlyItsOwnerReads(t *testing.T) {
	s := newStub(t)
	exportStub(s, http.StatusOK, exportedEntries)
	out := filepath.Join(t.TempDir(), "alice.ldif")
	r := s.run(t, runOpts{}, "get", "uid=alice,ou=people,dc=example,dc=test", "-o", out)
	expectCode(t, r, ExitOK)
	if r.stdout != "" || !strings.Contains(r.stderr, "Wrote 1 entry to "+out) {
		t.Errorf("stdout %q stderr %q", r.stdout, r.stderr)
	}
	info, err := os.Stat(out)
	if err != nil {
		t.Fatal(err)
	}
	// Windows has no Unix permission bits to report; it answers 0666 for any
	// file that is not read-only.
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Errorf("mode %v, want 0600", info.Mode().Perm())
	}
	r = s.run(t, runOpts{}, "get", "uid=alice,ou=people,dc=example,dc=test", "-o", out)
	expectCode(t, r, ExitUsage)
	r = s.run(t, runOpts{}, "get", "uid=alice,ou=people,dc=example,dc=test", "-o", out, "--force")
	expectCode(t, r, ExitOK)
}
