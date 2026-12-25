//go:build conformance

package conformance

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/hazame-hub/alder/internal/api"
	"github.com/hazame-hub/alder/internal/directory"
)

// A changeset is applied in order, and each change meets the directory the
// ones before it leave. These plan sets that only make sense read that way --
// a set that creates entries and then works on them, and a subtree deleted
// deepest first -- and apply each in one request, on both servers.
//
// The suite plans single changes almost everywhere else, which is how a plan
// that judged every change against the live directory alone went unnoticed:
// "Delete with contents" took one review per level of depth, and a set that
// added an entry and then modified it applied only the add.

const sequenceRoot = "ou=plan-sequence," + suffix

func ouChange(dnText, ou string) string {
	return fmt.Sprintf(`{"dn":%q,"type":"add","attributes":[
		{"name":"objectClass","values":[{"text":"top"},{"text":"organizationalUnit"}]},
		{"name":"ou","values":[{"text":%q}]}]}`, dnText, ou)
}

func deleteChange(dnText string) string {
	return fmt.Sprintf(`{"dn":%q,"type":"delete"}`, dnText)
}

func renameChange(dnText, newRDN string) string {
	return fmt.Sprintf(`{"dn":%q,"type":"modrdn","newRdn":%q,"deleteOldRdn":true}`, dnText, newRDN)
}

// applyAll hands every applicable item of a plan back to the apply endpoint
// in one request, baselines included.
func applyAll(t *testing.T, client *http.Client, base string, p api.Plan) httpResult {
	t.Helper()
	var buf bytes.Buffer
	buf.WriteString(`{"changes":[`)
	n := 0
	for _, item := range p.Items {
		if item.Record == nil {
			continue
		}
		record := *item.Record
		record.Baseline = item.Baseline
		encoded, err := json.Marshal(record)
		if err != nil {
			t.Fatalf("encoding a planned record: %v", err)
		}
		if n > 0 {
			buf.WriteByte(',')
		}
		buf.Write(encoded)
		n++
	}
	buf.WriteString(`]}`)
	return post(t, client, base+"/changeset/apply", buf.String())
}

func planOver(t *testing.T, client *http.Client, base string, changes ...string) api.Plan {
	t.Helper()
	res := post(t, client, base+"/plan", planRequest(false, changes...))
	if res.status != http.StatusOK {
		t.Fatalf("planning: status %d\n%s", res.status, res.body)
	}
	return decodeInto[api.Plan](t, res)
}

func wantPlanActions(t *testing.T, p api.Plan, want ...api.PlanAction) {
	t.Helper()
	if len(p.Items) != len(want) {
		t.Fatalf("%d items, want %d", len(p.Items), len(want))
	}
	for i, w := range want {
		item := p.Items[i]
		if item.Action != w {
			reason := ""
			if item.Reason != nil {
				reason = *item.Reason
			}
			t.Errorf("item %d (%s): %s, want %s (%s)", i, item.Dn, item.Action, w, reason)
		}
	}
}

func TestASetIsPlannedAgainstWhatItsEarlierChangesLeave(t *testing.T) {
	eachServer(t, func(t *testing.T, s server, sess directory.Session) {
		client, base := alder(t, s)
		inner := "ou=inner," + sequenceRoot
		kid := "cn=kid," + inner
		kid2 := "cn=kid2," + inner
		leaf := "cn=leaf," + sequenceRoot
		t.Cleanup(func() { deleteQuietly(t, sess, kid, kid2, leaf, inner, sequenceRoot) })

		// Created, then worked on, in one set.
		built := planOver(t, client, base,
			ouChange(sequenceRoot, "plan-sequence"),
			ouChange(inner, "inner"),
			fmt.Sprintf(`{"dn":%q,"type":"add","attributes":[
				{"name":"objectClass","values":[{"text":"top"},{"text":"person"}]},
				{"name":"cn","values":[{"text":"kid"}]},{"name":"sn","values":[{"text":"Kid"}]}]}`, kid),
			fmt.Sprintf(`{"dn":%q,"type":"modify","mods":[{"op":"add","name":"description","values":[{"text":"first"}]}]}`, kid),
			renameChange(kid, "cn=kid2"),
			modifyChange(kid2, "description", "second"),
			fmt.Sprintf(`{"dn":%q,"type":"add","attributes":[
				{"name":"objectClass","values":[{"text":"top"},{"text":"person"}]},
				{"name":"cn","values":[{"text":"leaf"}]},{"name":"sn","values":[{"text":"Leaf"}]}]}`, leaf),
		)
		wantPlanActions(t, built, api.PlanActionAdd, api.PlanActionAdd, api.PlanActionAdd,
			api.PlanActionModify, api.PlanActionRename, api.PlanActionModify, api.PlanActionAdd)
		if res := applyAll(t, client, base, built); res.status != http.StatusOK {
			t.Fatalf("applying the set: status %d\n%s", res.status, res.body)
		}
		if got := readOne(t, sess, kid2, "description"); got != "second" {
			t.Errorf("description of %s = %q, want the set's last word", kid2, got)
		}

		// What the directory would refuse, reported before anything runs.
		refused := planOver(t, client, base,
			ouChange("ou=x,ou=missing,"+sequenceRoot, "x"),
			fmt.Sprintf(`{"dn":%q,"type":"add","attributes":[
				{"name":"objectClass","values":[{"text":"top"},{"text":"groupOfNames"}]},
				{"name":"cn","values":[{"text":"g"}]},{"name":"member","values":[{"text":"not a dn"}]}]}`,
				"cn=g,"+sequenceRoot),
			modifyChange(leaf, "description", ""),
		)
		wantPlanActions(t, refused, api.PlanActionConflict, api.PlanActionInvalid, api.PlanActionInvalid)
		for i, code := range []api.PlanProblemCode{api.PlanProblemParentMissing,
			api.PlanProblemInvalidDnValue, api.PlanProblemEmptyValue} {
			if p := refused.Items[i].Problem; p == nil || p.Code != code {
				t.Errorf("item %d: problem %+v, want %s", i, p, code)
			}
		}

		// "Delete with contents": deepest first, one review, one apply.
		removed := planOver(t, client, base,
			deleteChange(kid2), deleteChange(inner), deleteChange(leaf), deleteChange(sequenceRoot))
		wantPlanActions(t, removed, api.PlanActionDelete, api.PlanActionDelete,
			api.PlanActionDelete, api.PlanActionDelete)
		if res := applyAll(t, client, base, removed); res.status != http.StatusOK {
			t.Fatalf("applying the subtree delete: status %d\n%s", res.status, res.body)
		}
		if _, err := sess.Read(ctx(t), mustDN(t, sequenceRoot), []string{"objectClass"}); !notFound(err) {
			t.Errorf("the subtree's root is still there after one apply (err %v)", err)
		}
	})
}

// A write the directory refuses for its content carries the directory's own
// words beside the code: "Object Class Violation (code 65)" alone does not say
// which attribute, and the server knows.
func TestARefusedWriteCarriesTheServersOwnWords(t *testing.T) {
	eachServer(t, func(t *testing.T, s server, sess directory.Session) {
		client, base := alder(t, s)
		target := "cn=refused," + sequenceRoot
		t.Cleanup(func() { deleteQuietly(t, sess, target, sequenceRoot) })
		if err := sess.Apply(ctx(t), directory.ChangeRecord{DN: mustDN(t, sequenceRoot), Type: directory.ChangeAdd,
			Attrs: []directory.Attribute{
				{Name: "objectClass", Values: [][]byte{[]byte("top"), []byte("organizationalUnit")}},
				{Name: "ou", Values: [][]byte{[]byte("plan-sequence")}},
			}}); err != nil {
			t.Fatalf("adding %s: %v", sequenceRoot, err)
		}

		// Sent without a plan, so the directory is what refuses it.
		res := post(t, client, base+"/changeset/apply", fmt.Sprintf(`{"changes":[{"dn":%q,"type":"add","attributes":[
			{"name":"objectClass","values":[{"text":"top"},{"text":"person"}]},
			{"name":"cn","values":[{"text":"refused"}]},{"name":"sn","values":[{"text":"R"}]},
			{"name":"mail","values":[{"text":"refused@alder.test"}]}]}]}`, target))
		if !strings.Contains(res.body, `"serverMessage"`) || !strings.Contains(strings.ToLower(res.body), "mail") {
			t.Errorf("the refusal does not carry the server's diagnostic naming mail: status %d\n%s",
				res.status, res.body)
		}
	})
}
