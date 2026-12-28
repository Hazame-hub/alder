package api

import (
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/directory/ldapdriver"
	"github.com/hazame-hub/alder/internal/schema"
)

// The baseline holding when the write lands, not only when it was checked.
//
// Each test plans a change, then lets the fake play another administrator
// whose write arrives between Alder's check and Alder's own write -- the race
// two sessions applying plans made from the same state ran, which both won.

const guardBob = "uid=bob,ou=people,dc=alder,dc=test"

func planMailChange(t *testing.T, rig *testRig, target, value string) ChangeRequest {
	t.Helper()
	p := planFor(t, rig, fmt.Sprintf(
		`{"changes":[{"dn":%q,"type":"modify","mods":[{"op":"replace","name":"mail",`+
			`"values":[{"text":%q}]}]}]}`, target, value))
	item := p.Items[0]
	if item.Record == nil || item.Baseline == nil {
		t.Fatalf("the plan returned nothing to apply: %+v", item)
	}
	return withBaseline(*item.Record, *item.Baseline)
}

// overtakenBy makes the next write to target fail with code, after changing the
// entry the way a concurrent writer would have.
func overtakenBy(entry *directory.Entry, target string, code uint16) func(directory.ChangeRecord) error {
	return func(ch directory.ChangeRecord) error {
		if !strings.EqualFold(ch.DN.String(), target) {
			return nil
		}
		entry.Set("mail", [][]byte{[]byte("someone-else@alder.test")})
		return &ldapdriver.Error{Code: code, Message: "refused"}
	}
}

func wantStale(t *testing.T, res response) Error {
	t.Helper()
	if res.Status != http.StatusConflict {
		t.Fatalf("status = %d, want 409\nbody: %s", res.Status, res.Body)
	}
	body := decode[Error](t, res)
	if body.Error != ErrorErrorConflict || body.Cause == nil || *body.Cause != ErrorCausePlanStale {
		t.Errorf("error = %q cause %v, want conflict / plan_stale", body.Error, body.Cause)
	}
	return body
}

// A write the directory refuses because the entry moved after the check is the
// stale plan it is, on the single-change path and on a set alike, for every
// refusal a moved entry produces.
func TestAWriteOvertakenAfterItsCheckIsReportedStale(t *testing.T) {
	for _, code := range []uint16{122, 16, 20, 32} {
		for _, path := range []string{"/api/v1/changes/apply", "/api/v1/changeset/apply"} {
			t.Run(fmt.Sprintf("%d %s", code, path), func(t *testing.T) {
				alice := personAt(t, planAlice, []string{"mail", "old@alder.test"},
					[]string{"entryCSN", "20261225000000.000001Z#000000#000#000000"})
				rig := planRig(t, alice)
				rig.fake.caps.Assertion = true
				change := planMailChange(t, rig, planAlice, "new@alder.test")
				rig.fake.onApply = overtakenBy(alice, planAlice, code)

				body := mustJSON(t, change)
				if path == "/api/v1/changeset/apply" {
					body = fmt.Sprintf(`{"changes":[%s]}`, body)
				}
				refusal := wantStale(t, rig.do(t, http.MethodPost, path, strings.NewReader(body)))
				if refusal.Affected == nil || len(*refusal.Affected) != 1 || (*refusal.Affected)[0].Dn != planAlice {
					t.Errorf("affected = %+v, want the one change", refusal.Affected)
				}
				if len(rig.fake.applied) != 0 {
					t.Errorf("%d writes recorded as applied", len(rig.fake.applied))
				}
			})
		}
	}
}

// The same refusal with the entry unmoved is the directory's own answer, not a
// stale plan: telling somebody to plan again would get them the same refusal.
func TestARefusalWithTheBaselineStillTrueIsNotStale(t *testing.T) {
	alice := personAt(t, planAlice, []string{"mail", "old@alder.test"})
	rig := planRig(t, alice)
	change := planMailChange(t, rig, planAlice, "new@alder.test")
	rig.fake.onApply = func(directory.ChangeRecord) error {
		return &ldapdriver.Error{Code: 20, Message: "Type or value exists"}
	}
	res := rig.do(t, http.MethodPost, "/api/v1/changes/apply", strings.NewReader(mustJSON(t, change)))
	if res.Status == http.StatusConflict || res.Status == http.StatusOK {
		t.Fatalf("status = %d, want the directory's error\nbody: %s", res.Status, res.Body)
	}
	if body := decode[Error](t, res); body.Cause != nil && *body.Cause == ErrorCausePlanStale {
		t.Errorf("reported stale: %+v", body)
	}
}

// Where the server offers the Assertion control, the write goes out exactly as
// planned, carrying the change sequence number read in the same read as the
// check.
func TestAnAssertedWriteIsThePlannedRecordWithItsCheckedVersion(t *testing.T) {
	alice := personAt(t, planAlice, []string{"mail", "old@alder.test"},
		[]string{"entryCSN", "20261225000000.000001Z#000000#000#000000"})
	rig := planRig(t, alice)
	rig.fake.caps.Assertion = true
	change := planMailChange(t, rig, planAlice, "new@alder.test")

	res := rig.do(t, http.MethodPost, "/api/v1/changes/apply", strings.NewReader(mustJSON(t, change)))
	if res.Status != http.StatusOK {
		t.Fatalf("status = %d\nbody: %s", res.Status, res.Body)
	}
	if want := "(entryCSN=20261225000000.000001Z#000000#000#000000)"; len(rig.fake.assertions) != 1 ||
		rig.fake.assertions[0] != want {
		t.Errorf("assertions = %q, want [%q]", rig.fake.assertions, want)
	}
	got := rig.fake.applied[0]
	if len(got.Mods) != 1 || got.Mods[0].Op != directory.ModReplace || !strings.EqualFold(got.Mods[0].Name, "mail") {
		t.Errorf("the directory received %+v, not the planned replacement", got.Mods)
	}
}

// Without the capability, nothing is asserted, however the driver is built.
func TestNoAssertionWithoutTheCapability(t *testing.T) {
	alice := personAt(t, planAlice, []string{"mail", "old@alder.test"}, []string{"entryCSN", "x"})
	rig := planRig(t, alice)
	change := planMailChange(t, rig, planAlice, "new@alder.test")
	res := rig.do(t, http.MethodPost, "/api/v1/changes/apply", strings.NewReader(mustJSON(t, change)))
	if res.Status != http.StatusOK {
		t.Fatalf("status = %d\nbody: %s", res.Status, res.Body)
	}
	if len(rig.fake.assertions) != 1 || rig.fake.assertions[0] != "" {
		t.Errorf("assertions = %q, want none", rig.fake.assertions)
	}
}

// Overtaken partway through a set: what ran is reported applied, the
// overtaken change is reported stale -- without "nothing was applied", which
// is no longer true -- and the rest not attempted.
func TestASetOvertakenPartwayReportsTheStaleChangeInItsOutcome(t *testing.T) {
	alice := personAt(t, planAlice, []string{"mail", "old@alder.test"})
	bob := personAt(t, guardBob, []string{"mail", "bob@alder.test"})
	rig := planRig(t, alice, bob)
	first := planMailChange(t, rig, guardBob, "b@alder.test")
	second := planMailChange(t, rig, planAlice, "a@alder.test")
	rig.fake.onApply = overtakenBy(alice, planAlice, 16)

	res := rig.do(t, http.MethodPost, "/api/v1/changeset/apply",
		strings.NewReader(fmt.Sprintf(`{"changes":[%s,%s]}`, mustJSON(t, first), mustJSON(t, second))))
	if res.Status != http.StatusOK {
		t.Fatalf("status = %d\nbody: %s", res.Status, res.Body)
	}
	result := decode[ChangesetResult](t, res)
	if result.AppliedCount != 1 || result.FailedIndex == nil || *result.FailedIndex != 1 {
		t.Fatalf("applied %d, failed at %v; want 1 and 1", result.AppliedCount, result.FailedIndex)
	}
	outcome := result.Outcomes[1].Error
	if outcome == nil || outcome.Error != ErrorErrorConflict || outcome.Cause == nil ||
		*outcome.Cause != ErrorCausePlanStale {
		t.Fatalf("outcome error = %+v, want conflict / plan_stale", outcome)
	}
	if strings.Contains(outcome.Message, "nothing was applied") {
		t.Errorf("the outcome claims nothing was applied after one change was: %q", outcome.Message)
	}
}

// A second change to an entry the same set has already written is checked
// against the entry before the run, so asserting that state would refuse it
// for the set's own first change. It goes unasserted.
func TestASecondChangeToTheSameEntryIsNotRefusedByTheFirst(t *testing.T) {
	alice := personAt(t, planAlice, []string{"mail", "old@alder.test"},
		[]string{"description", "before"}, []string{"entryCSN", "csn-1"})
	rig := planRig(t, alice)
	rig.fake.caps.Assertion = true
	p := planFor(t, rig, fmt.Sprintf(`{"changes":[
      {"dn":%q,"type":"modify","mods":[{"op":"replace","name":"mail","values":[{"text":"a@alder.test"}]}]},
      {"dn":%q,"type":"modify","mods":[{"op":"replace","name":"description","values":[{"text":"after"}]}]}
    ]}`, planAlice, planAlice))
	first := withBaseline(*p.Items[0].Record, *p.Items[0].Baseline)
	second := withBaseline(*p.Items[1].Record, *p.Items[1].Baseline)

	res := rig.do(t, http.MethodPost, "/api/v1/changeset/apply",
		strings.NewReader(fmt.Sprintf(`{"changes":[%s,%s]}`, mustJSON(t, first), mustJSON(t, second))))
	if res.Status != http.StatusOK {
		t.Fatalf("status = %d\nbody: %s", res.Status, res.Body)
	}
	if want := []string{"(entryCSN=csn-1)", ""}; fmt.Sprint(rig.fake.assertions) != fmt.Sprint(want) {
		t.Errorf("assertions = %q, want %q", rig.fake.assertions, want)
	}
}

func planAliceDelete(t *testing.T, rig *testRig) ChangeRequest {
	t.Helper()
	// Equality rules decide which values can be deleted by value; the shared
	// test schema has none.
	rig.fake.sch = schema.Load("cn=subschema", map[string][]string{
		schema.AttrAttributeTypes: {
			"( 2.5.4.0 NAME 'objectClass' EQUALITY objectIdentifierMatch SYNTAX 1.3.6.1.4.1.1466.115.121.1.38 )",
			"( 2.5.4.3 NAME 'cn' EQUALITY caseIgnoreMatch SYNTAX 1.3.6.1.4.1.1466.115.121.1.15 )",
			"( 0.9.2342.19200300.100.1.1 NAME 'uid' EQUALITY caseIgnoreMatch SYNTAX 1.3.6.1.4.1.1466.115.121.1.15 )",
			"( 0.9.2342.19200300.100.1.3 NAME 'mail' EQUALITY caseIgnoreIA5Match SYNTAX 1.3.6.1.4.1.1466.115.121.1.26 )",
		},
	})
	p := planFor(t, rig, fmt.Sprintf(`{"changes":[{"dn":%q,"type":"delete"}]}`, planAlice))
	item := p.Items[0]
	if item.Record == nil || item.Baseline == nil {
		t.Fatalf("the plan returned nothing to apply: %+v", item)
	}
	return withBaseline(*item.Record, *item.Baseline)
}

// Without the Assertion control a delete is preceded by a modify that deletes
// and re-adds the values it was checked against. An edit landed after the
// check refuses that modify, and the delete is never sent.
func TestADeleteWithoutTheControlIsPrecededByANoOpThatCatchesAnEdit(t *testing.T) {
	alice := personAt(t, planAlice, []string{"mail", "old@alder.test"})
	rig := planRig(t, alice)
	change := planAliceDelete(t, rig)
	var sent []directory.ChangeRecord
	rig.fake.onApply = func(ch directory.ChangeRecord) error {
		sent = append(sent, ch)
		if ch.Type == directory.ChangeModify {
			alice.Set("mail", [][]byte{[]byte("someone-else@alder.test")})
			return &ldapdriver.Error{Code: 16, Message: "no such attribute"}
		}
		return nil
	}
	wantStale(t, rig.do(t, http.MethodPost, "/api/v1/changes/apply", strings.NewReader(mustJSON(t, change))))
	if len(sent) != 1 || sent[0].Type != directory.ChangeModify {
		t.Fatalf("sent %+v, want the precheck alone", sent)
	}
	if mods := sent[0].Mods; len(mods) < 2 || mods[0].Op != directory.ModDelete || mods[1].Op != directory.ModAdd {
		t.Errorf("the precheck is %+v, want a delete and re-add of the checked values", mods)
	}
}

// A precheck this bind may not send (it may delete and not modify) proves
// nothing, and the delete goes as it always went.
func TestADeleteWhosePrecheckIsNotAllowedStillApplies(t *testing.T) {
	alice := personAt(t, planAlice, []string{"mail", "old@alder.test"})
	rig := planRig(t, alice)
	change := planAliceDelete(t, rig)
	rig.fake.onApply = func(ch directory.ChangeRecord) error {
		if ch.Type == directory.ChangeModify {
			return &ldapdriver.Error{Code: 50, Message: "insufficient access"}
		}
		return nil
	}
	res := rig.do(t, http.MethodPost, "/api/v1/changes/apply", strings.NewReader(mustJSON(t, change)))
	if res.Status != http.StatusOK {
		t.Fatalf("status = %d\nbody: %s", res.Status, res.Body)
	}
	if n := len(rig.fake.applied); n != 1 || rig.fake.applied[0].Type != directory.ChangeDelete {
		t.Errorf("applied %+v, want the delete", rig.fake.applied)
	}
}
