package plan

import (
	"fmt"
	"reflect"
	"testing"

	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/schema"
)

// guardSchema has equality rules, which is what decides whether a value can be
// deleted by value; the planner's own fixture deliberately has none.
func guardSchema(t *testing.T) *schema.Schema {
	t.Helper()
	sch := schema.Load("cn=subschema", map[string][]string{
		schema.AttrAttributeTypes: {
			"( 2.5.4.0 NAME 'objectClass' EQUALITY objectIdentifierMatch SYNTAX 1.3.6.1.4.1.1466.115.121.1.38 )",
			"( 2.5.4.3 NAME 'cn' EQUALITY caseIgnoreMatch SYNTAX 1.3.6.1.4.1.1466.115.121.1.15 )",
			"( 2.5.4.4 NAME ( 'sn' 'surname' ) EQUALITY caseIgnoreMatch SYNTAX 1.3.6.1.4.1.1466.115.121.1.15 )",
			"( 2.5.4.12 NAME 'title' EQUALITY caseIgnoreMatch SYNTAX 1.3.6.1.4.1.1466.115.121.1.15 )",
			"( 2.16.840.1.113730.3.1.241 NAME 'displayName' EQUALITY caseIgnoreMatch " +
				"SYNTAX 1.3.6.1.4.1.1466.115.121.1.15 SINGLE-VALUE )",
			"( 2.5.4.35 NAME 'userPassword' EQUALITY octetStringMatch SYNTAX 1.3.6.1.4.1.1466.115.121.1.40 )",
			"( 2.5.4.36 NAME 'userCertificate' EQUALITY certificateExactMatch SYNTAX 1.3.6.1.4.1.1466.115.121.1.8 )",
			"( 1.2.3.4 NAME 'noRule' SYNTAX 1.3.6.1.4.1.1466.115.121.1.15 )",
		},
	})
	if len(sch.Errors) != 0 {
		t.Fatalf("the test schema does not parse: %v", sch.Errors)
	}
	return sch
}

func guardEntry(t *testing.T, attrs map[string][]string) *directory.Entry {
	t.Helper()
	e := directory.NewEntry(mustParse(t, "cn=ada,ou=people,dc=example,dc=org"))
	for name, values := range attrs {
		vals := make([][]byte, len(values))
		for i, v := range values {
			vals[i] = []byte(v)
		}
		e.Set(name, vals)
	}
	return e
}

func modify(t *testing.T, mods ...directory.Mod) directory.ChangeRecord {
	t.Helper()
	return directory.ChangeRecord{
		DN:   mustParse(t, "cn=ada,ou=people,dc=example,dc=org"),
		Type: directory.ChangeModify,
		Mods: mods,
	}
}

func vals(values ...string) [][]byte {
	out := make([][]byte, len(values))
	for i, v := range values {
		out[i] = []byte(v)
	}
	return out
}

// With the Assertion control and a change sequence number, every kind of write
// on an existing entry is sent as planned with a filter naming it.
func TestGuardAssertsTheChangeSequenceNumberItWasCheckedAt(t *testing.T) {
	sch := guardSchema(t)
	live := guardEntry(t, map[string][]string{
		"title":    {"Engineer"},
		"entryCSN": {"20261225101500.123456Z#000000#000#000000"},
	})
	for _, record := range []directory.ChangeRecord{
		modify(t, directory.Mod{Op: directory.ModReplace, Name: "title", Values: vals("Lead")}),
		{DN: live.DN, Type: directory.ChangeDelete},
		{DN: live.DN, Type: directory.ChangeModRDN, NewRDN: "cn=grace", DeleteOldRDN: true},
	} {
		g := GuardFor(record, live, sch, true)
		if want := "(entryCSN=20261225101500.123456Z#000000#000#000000)"; g.Assertion != want {
			t.Errorf("%s: assertion = %q, want %q", record.Type, g.Assertion, want)
		}
		if g.SelfChecking || !reflect.DeepEqual(g.Record, record) {
			t.Errorf("%s: an asserted write must go out exactly as planned, got %+v", record.Type, g.Record)
		}
	}
}

// A value that needs escaping in a filter is escaped, not spliced.
func TestGuardEscapesTheAssertedValue(t *testing.T) {
	live := guardEntry(t, map[string][]string{"entryCSN": {"a*b(c)"}})
	g := GuardFor(directory.ChangeRecord{DN: live.DN, Type: directory.ChangeDelete}, live, nil, true)
	if want := `(entryCSN=a\2ab\28c\29)`; g.Assertion != want {
		t.Errorf("assertion = %q, want %q", g.Assertion, want)
	}
}

// An add and a password change carry no guard: the first is refused by the
// directory when the entry exists, the second depends on nothing readable.
func TestGuardLeavesAddsAndPasswordChangesAlone(t *testing.T) {
	live := guardEntry(t, map[string][]string{"entryCSN": {"x"}})
	for _, record := range []directory.ChangeRecord{
		{DN: live.DN, Type: directory.ChangeAdd, Attrs: []directory.Attribute{{Name: "cn", Values: vals("ada")}}},
		{DN: live.DN, Type: directory.ChangeSetPassword, NewPassword: "secret"},
	} {
		if g := GuardFor(record, live, guardSchema(t), true); g.Guarded() {
			t.Errorf("%s: guarded as %+v", record.Type, g)
		}
	}
	if g := GuardFor(modify(t, directory.Mod{Op: directory.ModReplace, Name: "title", Values: vals("x")}),
		nil, guardSchema(t), true); g.Guarded() {
		t.Errorf("no entry read, yet guarded as %+v", g)
	}
}

// Without the control -- or with it and no change sequence number to assert --
// a replacement is preceded by a deletion of exactly the values it was checked
// against, which fails if any of them has gone.
func TestGuardMakesAReplacementSelfChecking(t *testing.T) {
	sch := guardSchema(t)
	live := guardEntry(t, map[string][]string{"title": {"Engineer", "Mentor"}})
	record := modify(t, directory.Mod{Op: directory.ModReplace, Name: "title", Values: vals("Lead")})
	for _, assertion := range []bool{false, true} {
		g := GuardFor(record, live, sch, assertion)
		want := []directory.Mod{
			{Op: directory.ModDelete, Name: "title", Values: vals("Engineer", "Mentor")},
			{Op: directory.ModReplace, Name: "title", Values: vals("Lead")},
		}
		if g.Assertion != "" || !g.SelfChecking || !reflect.DeepEqual(g.Record.Mods, want) {
			t.Errorf("assertion offered %t: guard = %+v, want mods %+v", assertion, g, want)
		}
		if !reflect.DeepEqual(record.Mods, []directory.Mod{{Op: directory.ModReplace, Name: "title", Values: vals("Lead")}}) {
			t.Fatal("the planned record was changed in place")
		}
	}
}

// Removing a whole attribute becomes "delete these values, then replace with
// nothing": the same end state, and a valueless delete after the values would
// fail on the attribute it had just emptied.
func TestGuardMakesRemovingAnAttributeSelfChecking(t *testing.T) {
	live := guardEntry(t, map[string][]string{"displayName": {"Ada"}})
	g := GuardFor(modify(t, directory.Mod{Op: directory.ModDelete, Name: "displayName"}), live, guardSchema(t), false)
	want := []directory.Mod{
		{Op: directory.ModDelete, Name: "displayName", Values: vals("Ada")},
		{Op: directory.ModReplace, Name: "displayName"},
	}
	if !g.SelfChecking || !reflect.DeepEqual(g.Record.Mods, want) {
		t.Errorf("mods = %+v, want %+v", g.Record.Mods, want)
	}
}

// An attribute found under an alias is deleted under the name the change used.
func TestGuardFindsValuesUnderAnAlias(t *testing.T) {
	live := guardEntry(t, map[string][]string{"sn": {"Lovelace"}})
	g := GuardFor(modify(t, directory.Mod{Op: directory.ModReplace, Name: "surname", Values: vals("King")}),
		live, guardSchema(t), false)
	if !g.SelfChecking || !reflect.DeepEqual(g.Record.Mods[0],
		directory.Mod{Op: directory.ModDelete, Name: "surname", Values: vals("Lovelace")}) {
		t.Errorf("mods = %+v", g.Record.Mods)
	}
}

// Every case the deletion could not be trusted to match, or would not
// change the outcome, is sent as planned.
func TestGuardSendsAsPlannedWhatItCannotCheck(t *testing.T) {
	sch := guardSchema(t)
	many := make([]string, selfCheckingValueLimit+1)
	for i := range many {
		many[i] = string(rune('a'+i%26)) + string(rune('a'+i/26))
	}
	live := guardEntry(t, map[string][]string{
		"cn": {"ada"}, "userPassword": {"{SSHA}x"}, "userCertificate": {"der"},
		"noRule": {"v"}, "title": many, "objectClass": {"person"},
	})
	cases := map[string]directory.ChangeRecord{
		"the naming attribute": modify(t, directory.Mod{Op: directory.ModReplace, Name: "cn", Values: vals("ada", "a")}),
		"a secret":             modify(t, directory.Mod{Op: directory.ModReplace, Name: "userPassword", Values: vals("x")}),
		"a certificate rule":   modify(t, directory.Mod{Op: directory.ModReplace, Name: "userCertificate", Values: vals("y")}),
		"no equality rule":     modify(t, directory.Mod{Op: directory.ModReplace, Name: "noRule", Values: vals("w")}),
		"an option":            modify(t, directory.Mod{Op: directory.ModReplace, Name: "title;lang-fr", Values: vals("w")}),
		"too many values":      modify(t, directory.Mod{Op: directory.ModReplace, Name: "title", Values: vals("w")}),
		"objectClass":          modify(t, directory.Mod{Op: directory.ModReplace, Name: "objectClass", Values: vals("top")}),
		"an attribute not set": modify(t, directory.Mod{Op: directory.ModReplace, Name: "displayName", Values: vals("Ada")}),
		"an add of a value":    modify(t, directory.Mod{Op: directory.ModAdd, Name: "noRule", Values: vals("w2")}),
	}
	for name, record := range cases {
		if g := GuardFor(record, live, sch, false); g.Guarded() || !reflect.DeepEqual(g.Record, record) {
			t.Errorf("%s: guarded as %+v", name, g)
		}
	}
	if g := GuardFor(cases["too many values"], live, nil, false); g.Guarded() {
		t.Errorf("no schema, yet guarded as %+v", g)
	}
}

// Only the first modification of an attribute is guarded: after it, the values
// the check saw are not what a deletion would meet.
func TestGuardChecksOnlyTheFirstModificationOfAnAttribute(t *testing.T) {
	live := guardEntry(t, map[string][]string{"title": {"Engineer"}})
	g := GuardFor(modify(t,
		directory.Mod{Op: directory.ModDelete, Name: "title", Values: vals("Engineer")},
		directory.Mod{Op: directory.ModReplace, Name: "title", Values: vals("Lead")},
	), live, guardSchema(t), false)
	if g.Guarded() {
		t.Errorf("guarded as %+v", g)
	}
}

// applyMods is a modify as RFC 4511 defines it, over exact values: atomic, so
// one failing modification fails the lot and leaves the entry as it was.
func applyMods(entry map[string][]string, mods []directory.Mod) (map[string][]string, bool) {
	out := map[string][]string{}
	for k, v := range entry {
		out[k] = append([]string(nil), v...)
	}
	for _, m := range mods {
		var values []string
		for _, v := range m.Values {
			values = append(values, string(v))
		}
		have := out[m.Name]
		switch m.Op {
		case directory.ModReplace:
			have = values
		case directory.ModAdd:
			for _, v := range values {
				for _, h := range have {
					if h == v {
						return entry, false // attributeOrValueExists
					}
				}
				have = append(have, v)
			}
		case directory.ModDelete:
			if len(values) == 0 {
				if len(have) == 0 {
					return entry, false // noSuchAttribute
				}
				have = nil
				break
			}
			for _, v := range values {
				i := -1
				for j, h := range have {
					if h == v {
						i = j
					}
				}
				if i < 0 {
					return entry, false // noSuchAttribute
				}
				have = append(have[:i], have[i+1:]...)
			}
		}
		if len(have) == 0 {
			delete(out, m.Name)
		} else {
			out[m.Name] = have
		}
	}
	return out, true
}

// The property that lets a self-checking modify go out in place of the one
// reviewed: against the entry it was checked against, it leaves exactly what
// the reviewed modify leaves; against an entry whose checked values somebody
// has changed, it writes nothing.
func TestASelfCheckingModifyHasTheReviewedEffectOrNone(t *testing.T) {
	sch := guardSchema(t)
	checked := map[string][]string{"title": {"Engineer", "Mentor"}, "displayName": {"Ada"}}
	records := []directory.ChangeRecord{
		modify(t, directory.Mod{Op: directory.ModReplace, Name: "title", Values: vals("Lead")}),
		modify(t, directory.Mod{Op: directory.ModReplace, Name: "title", Values: vals("Engineer", "Lead")}),
		modify(t, directory.Mod{Op: directory.ModReplace, Name: "title"}),
		modify(t, directory.Mod{Op: directory.ModDelete, Name: "displayName"}),
		modify(t,
			directory.Mod{Op: directory.ModReplace, Name: "displayName", Values: vals("Grace")},
			directory.Mod{Op: directory.ModDelete, Name: "title", Values: vals("Mentor")}),
		modify(t, directory.Mod{Op: directory.ModAdd, Name: "title", Values: vals("Lead")}),
		modify(t, directory.Mod{Op: directory.ModAdd, Name: "title", Values: vals("Lead", "Coach")}),
	}
	moved := []map[string][]string{
		{"title": {"Engineer", "Architect"}, "displayName": {"Ada"}},
		{"title": {"Engineer", "Mentor"}, "displayName": {"Grace"}},
		{"displayName": {"Ada"}},
	}
	for i, record := range records {
		g := GuardFor(record, guardEntry(t, checked), sch, false)
		if !g.SelfChecking {
			t.Fatalf("record %d was not made self-checking", i)
		}
		want, ok := applyMods(checked, record.Mods)
		got, gotOK := applyMods(checked, g.Record.Mods)
		if !ok || !gotOK || !reflect.DeepEqual(got, want) {
			t.Errorf("record %d against the checked entry: got %v (%t), want %v (%t)", i, got, gotOK, want, ok)
		}
		for _, entry := range moved {
			touched := false
			for _, m := range record.Mods {
				if !reflect.DeepEqual(entry[m.Name], checked[m.Name]) {
					touched = true
				}
			}
			if !touched {
				continue
			}
			if after, ok := applyMods(entry, g.Record.Mods); ok {
				t.Errorf("record %d against %v: written, leaving %v", i, entry, after)
			}
		}
	}
}

// The 2026-12-25 final review: on 389 DS, an add of a value to an attribute
// that holds some was sent as it was, so an edit removing one of those values
// between the check and the write went unseen. It is now preceded by a
// deletion of exactly the checked values, which are added back with the new
// one -- except where that would be too many values, or a DN-valued
// attribute, whose delete and re-add a referential plugin acts on.
func TestGuardMakesAnAddToAHeldAttributeSelfChecking(t *testing.T) {
	sch := schema.Load("cn=subschema", map[string][]string{
		schema.AttrAttributeTypes: {
			"( 2.5.4.12 NAME 'title' EQUALITY caseIgnoreMatch SYNTAX 1.3.6.1.4.1.1466.115.121.1.15 )",
			"( 2.5.4.31 NAME 'member' EQUALITY distinguishedNameMatch SYNTAX 1.3.6.1.4.1.1466.115.121.1.12 )",
		},
	})
	live := guardEntry(t, map[string][]string{"title": {"Engineer"}, "member": {"cn=a,dc=x"}})
	g := GuardFor(modify(t, directory.Mod{Op: directory.ModAdd, Name: "title", Values: vals("Lead")}), live, sch, false)
	want := []directory.Mod{
		{Op: directory.ModDelete, Name: "title", Values: vals("Engineer")},
		{Op: directory.ModAdd, Name: "title", Values: vals("Engineer", "Lead")},
	}
	if !g.SelfChecking || !reflect.DeepEqual(g.Record.Mods, want) {
		t.Errorf("guard = %+v, want mods %+v", g, want)
	}
	if g := GuardFor(modify(t, directory.Mod{Op: directory.ModAdd, Name: "member", Values: vals("cn=b,dc=x")}),
		live, sch, false); g.Guarded() {
		t.Errorf("an add of a member was guarded as %+v", g)
	}
	many := make([]string, selfCheckingAddLimit+1)
	for i := range many {
		many[i] = fmt.Sprintf("t%d", i)
	}
	if g := GuardFor(modify(t, directory.Mod{Op: directory.ModAdd, Name: "title", Values: vals("Lead")}),
		guardEntry(t, map[string][]string{"title": many}), sch, false); g.Guarded() {
		t.Errorf("an add beside %d values was guarded as %+v", len(many), g)
	}
}

// A delete on a server without the Assertion control is preceded by a modify
// that deletes every value it can name and adds it straight back: nothing,
// against the entry it was checked against, and a refusal against one an
// edit has changed since.
func TestGuardPrecedesADeleteWithANoOpThatChecksTheEntry(t *testing.T) {
	sch := guardSchema(t)
	live := guardEntry(t, map[string][]string{
		"cn": {"ada"}, "title": {"Engineer", "Mentor"}, "displayName": {"Ada"},
		"userPassword": {"secret"}, "objectClass": {"top", "person"},
	})
	record := directory.ChangeRecord{DN: live.DN, Type: directory.ChangeDelete}
	live.Set("entryCSN", vals("x"))
	if g := GuardFor(record, live, sch, true); g.Assertion == "" || g.Precheck != nil {
		t.Errorf("guard = %+v, want the assertion alone", g)
	}
	live.Set("entryCSN", nil)
	g := GuardFor(record, live, sch, false)
	if g.Precheck == nil || !g.Guarded() || !reflect.DeepEqual(g.Record, record) {
		t.Fatalf("guard = %+v, want the delete as planned behind a precheck", g)
	}
	want := []directory.Mod{
		{Op: directory.ModDelete, Name: "displayName", Values: vals("Ada")},
		{Op: directory.ModAdd, Name: "displayName", Values: vals("Ada")},
		{Op: directory.ModDelete, Name: "title", Values: vals("Engineer", "Mentor")},
		{Op: directory.ModAdd, Name: "title", Values: vals("Engineer", "Mentor")},
	}
	if g.Precheck.Type != directory.ChangeModify || !reflect.DeepEqual(g.Precheck.Mods, want) {
		t.Fatalf("precheck = %+v, want %+v (no naming value, no secret, no objectClass)", g.Precheck, want)
	}
	checked := map[string][]string{"title": {"Engineer", "Mentor"}, "displayName": {"Ada"}}
	if after, ok := applyMods(checked, g.Precheck.Mods); !ok || !reflect.DeepEqual(after, checked) {
		t.Errorf("the precheck against the checked entry: %v (%t), want no change", after, ok)
	}
	for _, edited := range []map[string][]string{
		{"title": {"Engineer"}, "displayName": {"Ada"}},
		{"title": {"Engineer", "Mentor"}, "displayName": {"Grace"}},
		{"title": {"Engineer", "Mentor"}},
	} {
		if _, ok := applyMods(edited, g.Precheck.Mods); ok {
			t.Errorf("the precheck against %v was accepted", edited)
		}
	}
	if g := GuardFor(record, live, nil, false); g.Guarded() {
		t.Errorf("no schema, yet guarded as %+v", g)
	}
}
