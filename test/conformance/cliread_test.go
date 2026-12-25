//go:build conformance

package conformance

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/hazame-hub/alder/internal/cli"
	"github.com/hazame-hub/alder/internal/directory"
)

// Desired state and the ad-hoc reads, held to the same answer on both
// servers. 389 DS writes back the superclasses of the classes it is given,
// OpenLDAP keeps what it was given; and the two answer a search below a
// missing base differently. Neither difference may reach the person at the
// shell.

const cliReadOU = "ou=fix3-cli," + suffix

func cliReadDN(rdn string) string { return rdn + "," + cliReadOU }

var cliReadRDNs = []string{"uid=oc-structural", "uid=oc-chain", "uid=oc-top"}

func clearCLIReadOU(t *testing.T, sess directory.Session) {
	t.Helper()
	for _, rdn := range cliReadRDNs {
		_ = sess.Apply(ctx(t), directory.ChangeRecord{DN: mustDN(t, cliReadDN(rdn)), Type: directory.ChangeDelete})
	}
	_ = sess.Apply(ctx(t), directory.ChangeRecord{DN: mustDN(t, cliReadOU), Type: directory.ChangeDelete})
}

func seedCLIReadOU(t *testing.T, sess directory.Session) {
	t.Helper()
	clearCLIReadOU(t, sess)
	t.Cleanup(func() { clearCLIReadOU(t, sess) })
	mustApply(t, sess, directory.ChangeRecord{DN: mustDN(t, cliReadOU), Type: directory.ChangeAdd, Attrs: []directory.Attribute{
		{Name: "objectClass", Values: [][]byte{[]byte("top"), []byte("organizationalUnit")}},
		{Name: "ou", Values: [][]byte{[]byte("fix3-cli")}},
	}})
}

// A desired-state record settles after one apply however many of its
// superclasses it lists: the next plan has nothing to do, on both servers.
func TestCLIDesiredStateSettlesWhateverSuperclassesARecordLists(t *testing.T) {
	cases := []struct {
		rdn     string
		classes []string
	}{
		{"uid=oc-structural", []string{"inetOrgPerson"}},
		{"uid=oc-chain", []string{"top", "person", "organizationalPerson", "inetOrgPerson"}},
		{"uid=oc-top", []string{"top", "inetOrgPerson"}},
	}
	eachServer(t, func(t *testing.T, s server, sess directory.Session) {
		base := startAlder(t)
		seedCLIReadOU(t, sess)
		dir := t.TempDir()
		for _, tc := range cases {
			t.Run(tc.rdn, func(t *testing.T) {
				var b strings.Builder
				b.WriteString("dn: " + cliReadDN(tc.rdn) + "\n")
				for _, c := range tc.classes {
					b.WriteString("objectClass: " + c + "\n")
				}
				b.WriteString("uid: " + strings.TrimPrefix(tc.rdn, "uid=") + "\ncn: Probe\nsn: Probe\ndescription: first\n")
				file := filepath.Join(dir, strings.TrimPrefix(tc.rdn, "uid=")+".ldif")
				if err := os.WriteFile(file, []byte(b.String()), 0o600); err != nil {
					t.Fatal(err)
				}
				run := func(args ...string) cliResult { return alderCLI(t, base, s, cliOpts{}, args...) }

				wantExit(t, run("apply", file, "--mode", "desired", "--yes"), cli.ExitOK, "the first apply")
				wantExit(t, run("plan", file, "--mode", "desired", "--summary", "--detailed-exitcode"), cli.ExitOK,
					"the plan after the apply")

				// A real change is still one, and settles too.
				if err := os.WriteFile(file, []byte(strings.Replace(b.String(), "first", "second", 1)), 0o600); err != nil {
					t.Fatal(err)
				}
				r := run("plan", file, "--mode", "desired", "--json")
				wantExit(t, r, cli.ExitOK, "the plan of an edit")
				if strings.Contains(r.stdout, `"objectClass"`) && strings.Contains(r.stdout, `"replace"`) &&
					strings.Contains(r.stdout, "objectClass: ") {
					t.Errorf("the edit of description also replaces objectClass:\n%s", r.stdout)
				}
				wantExit(t, run("apply", file, "--mode", "desired", "--yes"), cli.ExitOK, "the apply of the edit")
				wantExit(t, run("plan", file, "--mode", "desired", "--summary", "--detailed-exitcode"), cli.ExitOK,
					"the plan after the edit")
			})
		}
	})
}

// alder get and alder search answer the same on both servers: the same LDIF
// for the same entry, the same exit status for a missing base, and a compact
// JSON entry.
func TestCLIGetAndSearchAnswerTheSameOnBothServers(t *testing.T) {
	var ldifs []string
	eachServer(t, func(t *testing.T, s server, sess directory.Session) {
		base := startAlder(t)
		seedCLIReadOU(t, sess)
		mustApply(t, sess, person(t, cliReadDN("uid=oc-structural"), "oc-structural", [2]string{"title", "Probe"}))
		run := func(args ...string) cliResult { return alderCLI(t, base, s, cliOpts{}, args...) }

		r := run("get", cliReadDN("uid=oc-structural"), "--attributes", "uid,cn,title")
		wantExit(t, r, cli.ExitOK, "get")
		if strings.Contains(r.stdout, "#") {
			t.Errorf("get wrote comments:\n%s", r.stdout)
		}
		ldifs = append(ldifs, r.stdout)

		r = run("get", cliReadDN("uid=oc-structural"), "--json")
		wantExit(t, r, cli.ExitOK, "get --json")
		var entry struct {
			DN         string              `json:"dn"`
			Attributes map[string][]string `json:"attributes"`
		}
		if err := json.Unmarshal([]byte(r.stdout), &entry); err != nil || entry.Attributes["title"][0] != "Probe" {
			t.Errorf("get --json: %v\n%s", err, r.stdout)
		}

		for _, args := range [][]string{
			{"search", "(objectClass=*)", "--base", cliReadDN("ou=nope")},
			{"search", "(objectClass=*)", "--base", cliReadDN("ou=nope"), "--json"},
			{"get", cliReadDN("uid=nobody")},
		} {
			r = run(args...)
			wantExit(t, r, cli.ExitNotApplicable, strings.Join(args, " "))
			if !strings.Contains(r.stderr, "there is no entry at") {
				t.Errorf("%v: stderr %s", args, r.stderr)
			}
		}

		r = run("search", "(uid=no-such-user)", "--base", cliReadOU)
		wantExit(t, r, cli.ExitOK, "a search that matches nothing below a base that exists")
		if r.stdout != "" || !strings.Contains(r.stderr, "matched no entry") {
			t.Errorf("stdout %q stderr %q", r.stdout, r.stderr)
		}
	})
	if len(ldifs) == 2 && ldifs[0] != ldifs[1] {
		t.Errorf("the two servers wrote different LDIF for the same entry:\n%s\n---\n%s", ldifs[0], ldifs[1])
	}
}
