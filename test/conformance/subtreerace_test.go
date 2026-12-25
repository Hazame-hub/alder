//go:build conformance

package conformance

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"testing"

	"github.com/hazame-hub/alder/internal/api"
	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/dn"
	"github.com/hazame-hub/alder/internal/filter"
)

// fix3Root is the branch the engine fixes of the 2026-12-25 review write
// under. Created and removed, with everything below it, by each test.
const fix3Root = "ou=fix3-engine," + suffix

// fix3Base creates fix3Root and removes it, subtree and all, afterwards.
func fix3Base(t *testing.T, sess directory.Session) dn.DN {
	t.Helper()
	base := mustDN(t, fix3Root)
	clearSubtree(sess, base)
	if err := sess.Apply(ctx(t), directory.ChangeRecord{
		DN: base, Type: directory.ChangeAdd,
		Attrs: []directory.Attribute{
			{Name: "objectClass", Values: bs("top", "organizationalUnit")},
			{Name: "ou", Values: bs("fix3-engine")},
		},
	}); err != nil {
		t.Fatalf("creating %s: %v", base, err)
	}
	t.Cleanup(func() { clearSubtree(sess, base) })
	return base
}

// clearSubtree deletes base and everything below it, deepest first.
func clearSubtree(sess directory.Session, base dn.DN) {
	c := context.Background()
	res, err := sess.Search(c, directory.SearchRequest{
		BaseDN: base, Scope: directory.ScopeSubtree, Filter: filter.Present("objectClass"),
		Attributes: []string{"1.1"}, Limit: 5000,
	})
	if err != nil {
		return
	}
	for depth := 32; depth >= len(base); depth-- {
		for _, e := range res.Entries {
			if len(e.DN) == depth {
				_ = sess.Apply(c, directory.ChangeRecord{DN: e.DN, Type: directory.ChangeDelete})
			}
		}
	}
}

func addOU(t *testing.T, sess directory.Session, target string) {
	t.Helper()
	d := mustDN(t, target)
	if err := sess.Apply(ctx(t), directory.ChangeRecord{DN: d, Type: directory.ChangeAdd, Attrs: []directory.Attribute{
		{Name: "objectClass", Values: bs("top", "organizationalUnit")},
		{Name: "ou", Values: [][]byte{[]byte(d.RDN()[0].Value)}},
	}}); err != nil {
		t.Fatalf("adding %s: %v", target, err)
	}
}

// NEW-1 of the 2026-12-25 review: a subtree delete planned whole, then a child
// added from elsewhere before the apply. The set used to delete the leaves and
// stop at the container with notAllowedOnNonLeaf. It is now refused whole, as
// stale, before anything is written.
func TestASubtreeDeleteIsRefusedWholeWhenAChildAppearsAfterThePlan(t *testing.T) {
	eachServer(t, func(t *testing.T, s server, sess directory.Session) {
		fix3Base(t, sess)
		client, base := alder(t, s)
		top := "ou=race," + fix3Root
		mid := "ou=mid," + top
		leaf := "ou=leaf," + mid
		for _, d := range []string{top, mid, leaf} {
			addOU(t, sess, d)
		}

		p := planOver(t, client, base, deleteChange(leaf), deleteChange(mid), deleteChange(top))
		wantPlanActions(t, p, api.PlanActionDelete, api.PlanActionDelete, api.PlanActionDelete)

		// Somebody else, in between.
		addOU(t, sess, "ou=late,"+mid)

		res := applyAll(t, client, base, p)
		if res.status != http.StatusConflict {
			t.Fatalf("status %d, want 409 with nothing applied\n%s", res.status, res.body)
		}
		body := decodeInto[api.Error](t, res)
		if body.Cause == nil || *body.Cause != api.ErrorCausePlanStale {
			t.Fatalf("refused, but not as stale: %s", res.body)
		}
		if body.Affected == nil || len(*body.Affected) != 1 || (*body.Affected)[0].Index != 1 {
			t.Errorf("affected = %+v, want the container that gained a child (index 1)", body.Affected)
		}
		for _, d := range []string{leaf, mid, top} {
			if _, err := sess.Read(ctx(t), mustDN(t, d), []string{"1.1"}); err != nil {
				t.Errorf("%s is gone after a refused set: %v", d, err)
			}
		}

		// And with nothing in the way the same shape still applies whole.
		deleteQuietly(t, sess, "ou=late,"+mid)
		p = planOver(t, client, base, deleteChange(leaf), deleteChange(mid), deleteChange(top))
		if res := applyAll(t, client, base, p); res.status != http.StatusOK {
			t.Fatalf("applying the quiet set: status %d\n%s", res.status, res.body)
		}
		if _, err := sess.Read(ctx(t), mustDN(t, top), []string{"1.1"}); err == nil {
			t.Errorf("%s is still there after the set applied", top)
		}
	})
}

// NEW-5 of the 2026-12-25 review: a delete planned, then the entry edited
// from elsewhere, then the delete applied. On a server with the Assertion
// control the guard refused it; on one without (389 DS here) the delete went
// through, destroying an edit nobody reviewed. A delete's baseline now binds
// the whole entry, so both servers refuse it as stale.
func TestADeleteIsStaleOnceTheEntryWasEditedAfterThePlan(t *testing.T) {
	eachServer(t, func(t *testing.T, s server, sess directory.Session) {
		fix3Base(t, sess)
		client, base := alder(t, s)
		target := "ou=edited," + fix3Root
		addOU(t, sess, target)

		p := planOver(t, client, base, deleteChange(target))
		wantPlanActions(t, p, api.PlanActionDelete)

		if err := sess.Apply(ctx(t), directory.ChangeRecord{DN: mustDN(t, target), Type: directory.ChangeModify,
			Mods: []directory.Mod{{Op: directory.ModReplace, Name: "description", Values: bs("edited after the plan")}}}); err != nil {
			t.Fatalf("the other administrator's edit: %v", err)
		}

		res := applyAll(t, client, base, p)
		if res.status != http.StatusConflict {
			t.Fatalf("status %d, want 409 plan_stale\n%s", res.status, res.body)
		}
		if got := readOne(t, sess, target, "description"); got != "edited after the plan" {
			t.Errorf("description = %q, want the edit left standing", got)
		}
	})
}

// NEW-2: a person who is a group's only member. /references flags the
// reference exactly where removing the value is a change the server's schema
// refuses -- on a server where groupOfNames requires member, the plan of that
// removal is invalid; where member is optional, it is an ordinary modify and
// the reference is not flagged.
func TestAReferenceThatIsTheLastRequiredValueIsFlagged(t *testing.T) {
	eachServer(t, func(t *testing.T, s server, sess directory.Session) {
		fix3Base(t, sess)
		client, base := alder(t, s)
		person := "cn=solo-person," + fix3Root
		group := "cn=solo-group," + fix3Root
		mustApply(t, sess, directory.ChangeRecord{DN: mustDN(t, person), Type: directory.ChangeAdd, Attrs: []directory.Attribute{
			{Name: "objectClass", Values: bs("top", "person")},
			{Name: "cn", Values: bs("solo-person")}, {Name: "sn", Values: bs("Solo")},
		}})
		mustApply(t, sess, directory.ChangeRecord{DN: mustDN(t, group), Type: directory.ChangeAdd, Attrs: []directory.Attribute{
			{Name: "objectClass", Values: bs("top", "groupOfNames")},
			{Name: "cn", Values: bs("solo-group")}, {Name: "member", Values: bs(person)},
		}})

		res := get(t, client, base+"/references?dn="+url.QueryEscape(person))
		if res.status != http.StatusOK {
			t.Fatalf("references: status %d\n%s", res.status, res.body)
		}
		list := decodeInto[api.ReferenceList](t, res)
		var ref *api.Reference
		for i := range list.References {
			if mustDN(t, list.References[i].Dn).Equal(mustDN(t, group)) {
				ref = &list.References[i]
			}
		}
		if ref == nil {
			t.Fatalf("the group is not among the references: %s", res.body)
		}
		flagged := ref.LastRequiredValue != nil && *ref.LastRequiredValue

		p := planOver(t, client, base, fmt.Sprintf(
			`{"dn":%q,"type":"modify","mods":[{"op":"delete","name":"member","values":[{"text":%q}]}]}`, group, ref.Value))
		want := api.PlanActionModify
		if flagged {
			want = api.PlanActionInvalid
		}
		wantPlanActions(t, p, want)
	})
}

// N4 of the 2026-12-25 review: a package that does not record its source
// (the default) preflighted against the server it was made on is not "a
// different product". Recording the source keeps the comparison. Nothing is
// written: building and preflighting a package only read.
func TestAPackageWithoutItsSourceIsNotADifferentProduct(t *testing.T) {
	eachServer(t, func(t *testing.T, s server, _ directory.Session) {
		client, base := alder(t, s)
		title := "fix3 preflight"
		changes := []api.ChangeRequest{decodeInto[api.ChangeRequest](t, httpResult{body: ouChange("ou=never-applied,"+fix3Root, "never-applied")})}
		for _, record := range []bool{false, true} {
			doc := buildPackageWith(t, client, base, api.PackageBuildRequest{Title: &title, Changes: changes, RecordSource: &record})
			r := preflightOverHTTP(t, client, base, doc, "")
			if r.Target.CrossVendor {
				t.Errorf("recordSource %v: called a different product on the server it was made on", record)
			}
		}
	})
}

// The plan checks the 2026-12-25 review found missing. Each is planned
// invalid, and each is checked against the directory itself: the same change
// sent straight to the server is refused, so the plan withholds nothing the
// directory would have accepted.
func TestPlanChecksMatchWhatBothServersRefuse(t *testing.T) {
	eachServer(t, func(t *testing.T, s server, sess directory.Session) {
		fix3Base(t, sess)
		client, base := alder(t, s)
		person := "cn=checked," + fix3Root
		mustApply(t, sess, directory.ChangeRecord{DN: mustDN(t, person), Type: directory.ChangeAdd, Attrs: []directory.Attribute{
			{Name: "objectClass", Values: bs("top", "person", "posixAccount")},
			{Name: "cn", Values: bs("checked")}, {Name: "sn", Values: bs("Checked")}, {Name: "uid", Values: bs("checked")},
			{Name: "uidNumber", Values: bs("4242")}, {Name: "gidNumber", Values: bs("4242")},
			{Name: "homeDirectory", Values: bs("/home/checked")}, {Name: "description", Values: bs("kept")},
		}})
		multi := "cn=mv+sn=rdn," + fix3Root
		mustApply(t, sess, directory.ChangeRecord{DN: mustDN(t, multi), Type: directory.ChangeAdd, Attrs: []directory.Attribute{
			{Name: "objectClass", Values: bs("top", "person")},
			{Name: "cn", Values: bs("mv")}, {Name: "sn", Values: bs("rdn")},
		}})

		for _, tc := range []struct {
			name   string
			change string
			record directory.ChangeRecord
			code   api.PlanProblemCode
		}{
			{"an integer that is not one",
				fmt.Sprintf(`{"dn":%q,"type":"modify","mods":[{"op":"replace","name":"uidNumber","values":[{"text":"abc"}]}]}`, person),
				directory.ChangeRecord{DN: mustDN(t, person), Type: directory.ChangeModify,
					Mods: []directory.Mod{{Op: directory.ModReplace, Name: "uidNumber", Values: bs("abc")}}},
				api.PlanProblemInvalidIntegerValue},
			{"an objectClass replace leaving attributes nothing permits",
				fmt.Sprintf(`{"dn":%q,"type":"modify","mods":[{"op":"replace","name":"objectClass","values":[{"text":"top"},{"text":"person"}]}]}`, person),
				directory.ChangeRecord{DN: mustDN(t, person), Type: directory.ChangeModify,
					Mods: []directory.Mod{{Op: directory.ModReplace, Name: "objectClass", Values: bs("top", "person")}}},
				api.PlanProblemAttributeNotPermitted},
			{"a rename whose deleteOldRdn removes a required value",
				fmt.Sprintf(`{"dn":%q,"type":"modrdn","newRdn":"cn=renamed","deleteOldRdn":true}`, multi),
				directory.ChangeRecord{DN: mustDN(t, multi), Type: directory.ChangeModRDN, NewRDN: "cn=renamed", DeleteOldRDN: true},
				api.PlanProblemMissingRequiredAttribute},
		} {
			t.Run(tc.name, func(t *testing.T) {
				p := planOver(t, client, base, tc.change)
				wantPlanActions(t, p, api.PlanActionInvalid)
				if got := p.Items[0].Problem; got == nil || got.Code != tc.code {
					t.Errorf("problem %+v, want %s", got, tc.code)
				}
				if err := sess.Apply(ctx(t), tc.record); err == nil {
					t.Errorf("the directory accepted the change the plan called invalid")
				}
			})
		}
	})
}
