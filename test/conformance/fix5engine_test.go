//go:build conformance

package conformance

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/hazame-hub/alder/internal/api"
	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/directory/ldapdriver"
	"github.com/hazame-hub/alder/internal/dn"
	"github.com/hazame-hub/alder/internal/plan"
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

// fix5Person adds an inetOrgPerson below fix5Root with a title and a
// displayName, for the guards to be checked against.
func fix5Person(t *testing.T, sess directory.Session, name string, titles ...string) dn.DN {
	t.Helper()
	d := mustDN(t, "cn="+name+","+fix5Root)
	mustApply(t, sess, directory.ChangeRecord{DN: d, Type: directory.ChangeAdd, Attrs: []directory.Attribute{
		{Name: "objectClass", Values: bs("top", "person", "organizationalPerson", "inetOrgPerson")},
		{Name: "cn", Values: bs(name)},
		{Name: "sn", Values: bs("Fix5")},
		{Name: "displayName", Values: bs("Fix 5 " + name)},
		{Name: "title", Values: bs(titles...)},
	}})
	return d
}

// The self-checking forms a server without the Assertion control gets (389 DS
// 3.1.2 in the harness), exercised on both servers by asking GuardFor for
// them as Alder does when the control is absent. The 2026-12-25 final review
// found two writes there unguarded: a delete, which won over an edit landed
// in the moment after its check, and an add of a value to an attribute that
// already held some.
func TestTheGuardsWithoutTheAssertionControl(t *testing.T) {
	eachServer(t, func(t *testing.T, s server, sess directory.Session) {
		fix5Base(t, sess)
		sch, err := sess.Schema(ctx(t))
		if err != nil {
			t.Fatalf("reading the schema: %v", err)
		}
		theirs := func(t *testing.T, target dn.DN) {
			t.Helper()
			if err := sess.Apply(ctx(t), directory.ChangeRecord{DN: target, Type: directory.ChangeModify,
				Mods: []directory.Mod{{Op: directory.ModReplace, Name: "title", Values: bs("Theirs")}}}); err != nil {
				t.Fatalf("the other administrator's change: %v", err)
			}
		}
		code := func(err error) uint16 {
			var ldapErr *ldapdriver.Error
			if errors.As(err, &ldapErr) {
				return ldapErr.Code
			}
			return 0
		}
		titles := func(t *testing.T, target dn.DN) []string {
			t.Helper()
			e, err := sess.Read(ctx(t), target, []string{"title"})
			if err != nil {
				t.Fatalf("reading %s: %v", target, err)
			}
			got := e.GetStrings("title")
			sort.Strings(got)
			return got
		}

		t.Run("a delete after an edit", func(t *testing.T) {
			target := fix5Person(t, sess, "del-raced", "Engineer", "Mentor")
			live, err := sess.Read(ctx(t), target, []string{"*"})
			if err != nil {
				t.Fatal(err)
			}
			g := plan.GuardFor(directory.ChangeRecord{DN: target, Type: directory.ChangeDelete}, live, sch, false)
			if g.Precheck == nil {
				t.Fatalf("no precheck for a delete: %+v", g)
			}
			theirs(t, target)
			if err := sess.Apply(ctx(t), *g.Precheck); code(err) != 16 {
				t.Fatalf("the precheck after an edit: %v, want noSuchAttribute (16)", err)
			}
			if got := titles(t, target); len(got) != 1 || got[0] != "Theirs" {
				t.Errorf("title = %v, want the other administrator's edit left standing", got)
			}
		})
		t.Run("a delete nobody raced", func(t *testing.T) {
			target := fix5Person(t, sess, "del-quiet", "Engineer", "Mentor")
			live, err := sess.Read(ctx(t), target, []string{"*"})
			if err != nil {
				t.Fatal(err)
			}
			g := plan.GuardFor(directory.ChangeRecord{DN: target, Type: directory.ChangeDelete}, live, sch, false)
			if g.Precheck == nil {
				t.Fatalf("no precheck for a delete: %+v", g)
			}
			if err := sess.Apply(ctx(t), *g.Precheck); err != nil {
				t.Fatalf("the precheck with nothing in its way: %v", err)
			}
			if got := titles(t, target); len(got) != 2 || got[0] != "Engineer" || got[1] != "Mentor" {
				t.Errorf("the precheck changed title to %v", got)
			}
			if err := sess.Apply(ctx(t), g.Record); err != nil {
				t.Fatalf("the delete after its precheck: %v", err)
			}
		})
		t.Run("an add of a value after an edit", func(t *testing.T) {
			target := fix5Person(t, sess, "add-raced", "Engineer")
			live, err := sess.Read(ctx(t), target, []string{"title"})
			if err != nil {
				t.Fatal(err)
			}
			g := plan.GuardFor(directory.ChangeRecord{DN: target, Type: directory.ChangeModify,
				Mods: []directory.Mod{{Op: directory.ModAdd, Name: "title", Values: bs("Lead")}}}, live, sch, false)
			if !g.SelfChecking {
				t.Fatalf("an add to a held attribute is not self-checking: %+v", g)
			}
			theirs(t, target)
			if err := sess.Apply(ctx(t), g.Record); code(err) != 16 {
				t.Fatalf("the guarded add after an edit: %v, want noSuchAttribute (16)", err)
			}
			if got := titles(t, target); len(got) != 1 || got[0] != "Theirs" {
				t.Errorf("title = %v, want the other administrator's edit alone", got)
			}
		})
		t.Run("an add of a value nobody raced", func(t *testing.T) {
			target := fix5Person(t, sess, "add-quiet", "Engineer")
			live, err := sess.Read(ctx(t), target, []string{"title"})
			if err != nil {
				t.Fatal(err)
			}
			g := plan.GuardFor(directory.ChangeRecord{DN: target, Type: directory.ChangeModify,
				Mods: []directory.Mod{{Op: directory.ModAdd, Name: "title", Values: bs("Lead")}}}, live, sch, false)
			if err := sess.Apply(ctx(t), g.Record); err != nil {
				t.Fatalf("the guarded add with nothing in its way: %v", err)
			}
			if got := titles(t, target); len(got) != 2 || got[0] != "Engineer" || got[1] != "Lead" {
				t.Errorf("title = %v, want exactly the reviewed add: [Engineer Lead]", got)
			}
		})
	})
}

// BUG-10 of the 2026-12-24 review: a schema add reusing a defined name, or
// redefining a core OID in a configuration entry, was planned as an ordinary
// modify. Planned only; nothing is written.
func TestASchemaAddCollidingWithADefinitionIsAConflict(t *testing.T) {
	for _, s := range servers {
		t.Run(s.name, func(t *testing.T) {
			connectForSchema(t, s) // skips, as every schema test does, without the harness
			client, base := alderSession(t, s, true)
			target, attr := "cn={0}core,cn=schema,cn=config", "olcAttributeTypes"
			if res := get(t, client, base+"/entry?dn="+url.QueryEscape(target)); res.status != http.StatusOK {
				target, attr = "cn=schema", "attributeTypes"
			}
			adds := []string{"( 1.3.6.1.4.1.99999.77.1 NAME 'cn' SYNTAX 1.3.6.1.4.1.1466.115.121.1.15 )"}
			if attr == "olcAttributeTypes" {
				adds = append(adds, "( 2.5.4.3 NAME 'cn' SYNTAX 1.3.6.1.4.1.1466.115.121.1.15 )")
			}
			for _, def := range adds {
				change := fmt.Sprintf(`{"dn":%q,"type":"modify","mods":[{"op":"add","name":%q,"values":[{"text":%q}]}]}`,
					target, attr, def)
				p := planOver(t, client, base, change)
				item := p.Items[0]
				if item.Action != api.PlanActionConflict || item.Problem == nil ||
					item.Problem.Code != api.PlanProblemDefinitionExists {
					t.Errorf("%s in %s: %s %+v, want conflict definition_exists", def, target, item.Action, item.Problem)
				}
			}
		})
	}
}

// F-28-1 of the 2026-12-28 re-audit: on 389 DS an ldapSubEntry (a role, a
// class-of-service entry, a password policy, a replication conflict) is left
// out of any search whose filter does not name its class. "Delete with
// contents" listed a container's subtree with (objectClass=*), so a container
// holding one planned clean, deleted its leaves and stopped on
// notAllowedOnNonLeaf with half the subtree gone. A one-level or subtree
// search for every entry now names the class, so the listing, the tree's
// expander and the plan's check of children all see it, and the set deletes
// whole. A server whose schema has no ldapSubEntry class has nothing hidden
// this way, and the test says so rather than pretending to cover it.
func TestADeleteWithContentsSeesHiddenSubentries(t *testing.T) {
	eachServer(t, func(t *testing.T, s server, sess directory.Session) {
		sch, err := sess.Schema(ctx(t))
		if err != nil {
			t.Fatal(err)
		}
		if sch.ObjectClass("ldapSubEntry") == nil {
			t.Skipf("%s has no ldapSubEntry class, so no entry is hidden from (objectClass=*)", s.name)
		}
		fix5Base(t, sess)
		ou := "ou=hidden," + fix5Root
		addOU(t, sess, ou)
		leaf := "ou=leaf," + ou
		addOU(t, sess, leaf)
		lonely := "ou=lonely," + ou
		addOU(t, sess, lonely)
		for _, sub := range []string{"cn=sub," + ou, "cn=sub," + lonely} {
			mustApply(t, sess, directory.ChangeRecord{DN: mustDN(t, sub), Type: directory.ChangeAdd, Attrs: []directory.Attribute{
				{Name: "objectClass", Values: bs("top", "nsContainer", "ldapSubEntry")},
				{Name: "cn", Values: bs("sub")},
			}})
		}

		// The tree draws an expander on a container whose only child is hidden.
		browser, ok := sess.(interface {
			HasChildren(context.Context, dn.DN) (bool, error)
		})
		if !ok {
			t.Fatal("the session cannot say whether an entry has children")
		}
		has, err := browser.HasChildren(ctx(t), mustDN(t, lonely))
		if err != nil || !has {
			t.Errorf("%s holds a subentry, but HasChildren answered %v, %v", lonely, has, err)
		}

		// The listing "Delete with contents" makes.
		client, base := alder(t, s)
		res := post(t, client, base+"/search",
			fmt.Sprintf(`{"baseDn":%q,"scope":"sub","filter":"(objectClass=*)","attributes":["1.1"]}`, ou))
		if res.status != http.StatusOK {
			t.Fatalf("listing: status %d\n%s", res.status, res.body)
		}
		listed := decodeInto[api.SearchResponse](t, res)
		dns := make([]string, 0, len(listed.Entries))
		for _, e := range listed.Entries {
			dns = append(dns, e.Dn)
		}
		if len(dns) != 5 {
			t.Fatalf("the subtree listing holds %d entries, want 5 (the two subentries included): %v", len(dns), dns)
		}

		// Deepest first, as the dialog stages it, then applied whole.
		sort.Slice(dns, func(i, j int) bool { return strings.Count(dns[i], ",") > strings.Count(dns[j], ",") })
		changes := make([]string, 0, len(dns))
		for _, d := range dns {
			changes = append(changes, deleteChange(d))
		}
		p := planOver(t, client, base, changes...)
		applied := applyAll(t, client, base, p)
		if applied.status != http.StatusOK {
			t.Fatalf("apply: status %d\n%s", applied.status, applied.body)
		}
		out := decodeInto[api.ChangesetResult](t, applied)
		if out.FailedIndex != nil || out.AppliedCount != len(dns) {
			t.Fatalf("applied %d of %d\n%s", out.AppliedCount, len(dns), applied.body)
		}
	})
}

// F-R2-1 of the 2026-12-28 re-audit: on a server without the Assertion
// control, a guarded delete sends a modify first that deletes each value it
// names and adds it back, and a self-checking modify does the same for the
// attribute it replaces. 389 DS's Class of Service adds values the entry does
// not store; naming one failed with noSuchAttribute, read as "someone changed
// this entry", so no entry a CoS covers could be deleted or have that
// attribute set from a plan. Guards now name stored values only, where the
// server can say which those are. A server without Class of Service has
// nothing to cover, and the test says so.
func TestAnEntryAClassOfServiceCoversIsDeletedFromAPlan(t *testing.T) {
	eachServer(t, func(t *testing.T, s server, sess directory.Session) {
		sch, err := sess.Schema(ctx(t))
		if err != nil {
			t.Fatal(err)
		}
		if sch.ObjectClass("cosPointerDefinition") == nil || sch.ObjectClass("cosTemplate") == nil {
			t.Skipf("%s has no Class of Service", s.name)
		}
		fix5Base(t, sess)
		template := "cn=fix5-cos-template," + fix5Root
		mustApply(t, sess, directory.ChangeRecord{DN: mustDN(t, template), Type: directory.ChangeAdd, Attrs: []directory.Attribute{
			{Name: "objectClass", Values: bs("top", "cosTemplate", "extensibleObject")},
			{Name: "cn", Values: bs("fix5-cos-template")},
			{Name: "postalCode", Values: bs("12345")},
		}})
		mustApply(t, sess, directory.ChangeRecord{DN: mustDN(t, "cn=fix5-cos,"+fix5Root), Type: directory.ChangeAdd, Attrs: []directory.Attribute{
			{Name: "objectClass", Values: bs("top", "ldapSubEntry", "cosSuperDefinition", "cosPointerDefinition")},
			{Name: "cn", Values: bs("fix5-cos")},
			{Name: "cosTemplateDn", Values: bs(template)},
			{Name: "cosAttribute", Values: bs("postalCode")},
		}})
		covered := fix5Person(t, sess, "fix5-covered", "Covered")
		other := fix5Person(t, sess, "fix5-covered-2", "Covered")

		// The CoS cache is rebuilt in the background after its definition
		// is added: wait until a read shows the value it supplies.
		client, base := alder(t, s)
		deadline := time.Now().Add(20 * time.Second)
		for {
			res := get(t, client, base+"/entry?dn="+url.QueryEscape(covered.String()))
			if res.status == http.StatusOK && strings.Contains(res.body, "12345") {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("the Class of Service never supplied its value:\n%s", res.body)
			}
			time.Sleep(200 * time.Millisecond)
		}

		for _, c := range []struct{ what, change string }{
			{"setting the attribute the CoS supplies", fmt.Sprintf(
				`{"dn":%q,"type":"modify","mods":[{"op":"replace","name":"postalCode","values":[{"text":"99999"}]}]}`, other)},
			{"deleting a covered entry", deleteChange(covered.String())},
		} {
			p := planOver(t, client, base, c.change)
			res := applyAll(t, client, base, p)
			if res.status != http.StatusOK {
				t.Fatalf("%s: status %d\n%s", c.what, res.status, res.body)
			}
			if out := decodeInto[api.ChangesetResult](t, res); out.FailedIndex != nil || out.AppliedCount != 1 {
				t.Errorf("%s: applied %d\n%s", c.what, out.AppliedCount, res.body)
			}
		}
	})
}
