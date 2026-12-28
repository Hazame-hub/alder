//go:build conformance

package conformance

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/hazame-hub/alder/internal/api"
	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/dn"
)

// The engine fixes of the 2026-12-25 final review's "Justesse (moteur)" list
// write under fix5Root, created and removed with everything below it by each
// test.
const fix5Root = "ou=fix5-engine," + suffix

func fix5Base(t *testing.T, sess directory.Session) dn.DN {
	t.Helper()
	base := mustDN(t, fix5Root)
	clearSubtree(sess, base)
	if err := sess.Apply(ctx(t), directory.ChangeRecord{
		DN: base, Type: directory.ChangeAdd,
		Attrs: []directory.Attribute{
			{Name: "objectClass", Values: bs("top", "organizationalUnit")},
			{Name: "ou", Values: bs("fix5-engine")},
		},
	}); err != nil {
		t.Fatalf("creating %s: %v", base, err)
	}
	t.Cleanup(func() { clearSubtree(sess, base) })
	return base
}

// NEW-F3 of the 2026-12-25 final review: on 389 DS a paging cookie sent a
// second time returned the page after the one it first returned, and one sent
// with another filter or base was applied to it. A continuation is now bound
// to its request and spent by its first use; both misuses are a 409 on both
// servers, for the tree and /search, and the straight listing is unchanged.
func TestAPagingContinuationIsRefusedOnReplayOrAnotherRequest(t *testing.T) {
	eachServer(t, func(t *testing.T, s server, sess directory.Session) {
		fix5Base(t, sess)
		ou := "ou=paging," + fix5Root
		addOU(t, sess, ou)
		const children = 45
		for i := range children {
			mustApply(t, sess, directory.ChangeRecord{DN: mustDN(t, fmt.Sprintf("cn=p%04d,%s", i, ou)),
				Type: directory.ChangeAdd, Attrs: []directory.Attribute{
					{Name: "objectClass", Values: bs("top", "organizationalRole")},
					{Name: "cn", Values: bs(fmt.Sprintf("p%04d", i))},
				}})
		}
		client, base := alder(t, s)

		search := func(filter, baseDN, cookie string) httpResult {
			body := fmt.Sprintf(`{"baseDn":%q,"scope":"one","filter":%q,"attributes":["cn"],"limit":15,"pageSize":15`, baseDN, filter)
			if cookie != "" {
				body += fmt.Sprintf(`,"cookie":%q`, cookie)
			}
			return post(t, client, base+"/search", body+"}")
		}
		tree := func(parent, cookie string) httpResult {
			target := fmt.Sprintf("%s/tree?limit=15&dn=%s", base, url.QueryEscape(parent))
			if cookie != "" {
				target += "&cookie=" + url.QueryEscape(cookie)
			}
			return get(t, client, target)
		}
		type page struct {
			Entries []struct{ Dn string } `json:"entries"`
			Nodes   []struct{ Dn string } `json:"nodes"`
			Cookie  *string               `json:"cookie"`
		}
		read := func(res httpResult, last bool) page {
			t.Helper()
			if res.status != http.StatusOK {
				t.Fatalf("status %d\n%s", res.status, res.body)
			}
			var p page
			if err := json.Unmarshal([]byte(res.body), &p); err != nil {
				t.Fatalf("%v\n%s", err, res.body)
			}
			if p.Cookie == nil && !last {
				t.Fatalf("a page of %d children carries no continuation\n%s", children, res.body)
			}
			return p
		}
		want409 := func(what string, res httpResult) {
			t.Helper()
			if res.status != http.StatusConflict {
				t.Errorf("%s: status %d, want 409\n%s", what, res.status, res.body)
			}
		}

		first := read(search("(objectClass=*)", ou, ""), false)
		second := read(search("(objectClass=*)", ou, *first.Cookie), false)
		want409("/search, the same continuation again", search("(objectClass=*)", ou, *first.Cookie))
		want409("/search, with another filter", search("(cn=p00*)", ou, *second.Cookie))
		want409("/search, with another base", search("(objectClass=*)", fix5Root, *second.Cookie))
		// A refusal spends nothing: the continuation still gives its page.
		third := read(search("(objectClass=*)", ou, *second.Cookie), true)
		seen := map[string]bool{}
		for _, p := range []page{first, second, third} {
			for _, e := range p.Entries {
				seen[e.Dn] = true
			}
		}
		if len(seen) != children {
			t.Errorf("three pages of 15 hold %d distinct entries, want %d", len(seen), children)
		}

		t1 := read(tree(ou, ""), false)
		t2 := read(tree(ou, *t1.Cookie), false)
		want409("/tree, the same continuation again", tree(ou, *t1.Cookie))
		want409("/tree, under another parent", tree(fix5Root, *t2.Cookie))
		if len(t2.Nodes) != 15 {
			t.Errorf("the second tree page holds %d children, want 15", len(t2.Nodes))
		}
	})
}

// The 2026-12-25 final review: a child added from elsewhere while a planned
// subtree delete runs. Before, 2 of 10 tight races on OpenLDAP deleted every
// leaf and stopped at the container with a bare notAllowedOnNonLeaf. Now the
// set looks at the container again as it goes and right before its delete,
// and wherever it stops it says so as stale, naming the child that appeared.
// The window is narrowed, not closed: the test asserts the outcome is always
// one of the honest ones, and that a stop names the intruder.
func TestASubtreeDeleteRacedByANewChildStopsNamingIt(t *testing.T) {
	eachServer(t, func(t *testing.T, s server, sess directory.Session) {
		fix5Base(t, sess)
		client, base := alder(t, s)
		const leaves = 20
		stopped, whole := 0, 0
		var leftBehind []int // leaves deleted before each stop
		for trial := range 10 {
			ou := fmt.Sprintf("ou=race%d,%s", trial, fix5Root)
			addOU(t, sess, ou)
			changes := make([]string, 0, leaves+1)
			for i := range leaves {
				leaf := fmt.Sprintf("ou=l%02d,%s", i, ou)
				addOU(t, sess, leaf)
				changes = append(changes, deleteChange(leaf))
			}
			changes = append(changes, deleteChange(ou))
			p := planOver(t, client, base, changes...)

			late := "ou=late," + ou
			added := make(chan error, 1)
			go func() {
				time.Sleep(time.Duration(trial) * 2 * time.Millisecond)
				added <- sess.Apply(context.Background(), directory.ChangeRecord{
					DN: mustDN(t, late), Type: directory.ChangeAdd,
					Attrs: []directory.Attribute{
						{Name: "objectClass", Values: bs("top", "organizationalUnit")},
						{Name: "ou", Values: bs("late")},
					}})
			}()
			res := applyAll(t, client, base, p)
			addErr := <-added

			switch res.status {
			case http.StatusConflict:
				body := decodeInto[api.Error](t, res)
				if body.Cause == nil || *body.Cause != api.ErrorCausePlanStale {
					t.Errorf("trial %d: refused, but not as stale: %s", trial, res.body)
				}
				stopped++
			case http.StatusOK:
				out := decodeInto[api.ChangesetResult](t, res)
				if out.FailedIndex == nil {
					if out.AppliedCount != leaves+1 || addErr == nil {
						t.Errorf("trial %d: applied %d with the late add answering %v", trial, out.AppliedCount, addErr)
					}
					whole++
					continue
				}
				stop := out.Outcomes[*out.FailedIndex]
				if stop.Error == nil || stop.Error.Cause == nil || *stop.Error.Cause != api.ErrorCausePlanStale ||
					!strings.Contains(stop.Error.Message, "ou=late") {
					t.Errorf("trial %d: stopped at %d without naming the new child as stale: %+v", trial, *out.FailedIndex, stop.Error)
				}
				leftBehind = append(leftBehind, out.AppliedCount)
				stopped++
			default:
				t.Errorf("trial %d: status %d\n%s", trial, res.status, res.body)
			}
			if addErr != nil {
				t.Errorf("trial %d: the late child was refused (%v) but the set stopped for it", trial, addErr)
			}
		}
		t.Logf("%s: %d runs stopped for the new child (leaves deleted before each stop: %v), %d applied whole before it arrived",
			s.name, stopped, leftBehind, whole)
	})
}
