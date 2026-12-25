package plan

import (
	"testing"

	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/dn"
)

// A server's own vocabulary is not a schema violation.
//
// 389 Directory Server keeps its configuration in attributes its published
// schema does not define. The server accepted them on the entry, so modifying
// one is a question for the server, not for a schema that says nothing about
// it -- and calling it invalid would withhold a change the directory accepts,
// which is the one failure this check must not have.
func TestAnAttributeTheEntryHoldsAndTheSchemaDoesNotDefineIsLeftToTheServer(t *testing.T) {
	sch := testSchema(t)
	target, err := dn.Parse("cn=config")
	if err != nil {
		t.Fatal(err)
	}
	live := directory.NewEntry(target)
	live.Set("objectClass", [][]byte{[]byte("top")})
	live.Set("nsslapd-sizelimit", [][]byte{[]byte("2000")})

	modify := directory.ChangeRecord{DN: target, Type: directory.ChangeModify,
		Mods: []directory.Mod{{Op: directory.ModReplace, Name: "nsslapd-sizelimit", Values: [][]byte{[]byte("2001")}}}}
	if p := validate(sch, modify, live); p != nil {
		t.Fatalf("modifying an attribute the server already holds was refused: %+v", p)
	}

	// An attribute the entry does not hold and the schema does not define is
	// still a mistake the schema can point out.
	typo := directory.ChangeRecord{DN: target, Type: directory.ChangeModify,
		Mods: []directory.Mod{{Op: directory.ModReplace, Name: "nsslapd-sizelimt", Values: [][]byte{[]byte("1")}}}}
	if p := validate(sch, typo, live); p == nil || p.Code != ProblemAttributeUndefined {
		t.Fatalf("a misspelt attribute was accepted: %+v", p)
	}

	// And a new entry gets no such allowance: nothing has accepted it yet.
	add := directory.ChangeRecord{DN: target, Type: directory.ChangeAdd, Attrs: []directory.Attribute{
		{Name: "objectClass", Values: [][]byte{[]byte("top")}},
		{Name: "nsslapd-sizelimit", Values: [][]byte{[]byte("1")}},
	}}
	if p := validate(sch, add, nil); p == nil || p.Code != ProblemAttributeUndefined {
		t.Fatalf("an undefined attribute on a new entry was accepted: %+v", p)
	}
}

// A modify that empties a required attribute is refused by both servers, so
// the plan says so -- but only from values it read, never from an entry it
// could not see.
func TestAModifyThatLeavesARequiredAttributeEmptyIsInvalid(t *testing.T) {
	sch := testSchema(t)
	target, err := dn.Parse("uid=ana,ou=people,dc=alder,dc=test")
	if err != nil {
		t.Fatal(err)
	}
	live := directory.NewEntry(target)
	live.Set("objectClass", [][]byte{[]byte("top"), []byte("person")})
	live.Set("cn", [][]byte{[]byte("Ana")})
	live.Set("sn", [][]byte{[]byte("One"), []byte("Two")})

	modify := func(mods ...directory.Mod) directory.ChangeRecord {
		return directory.ChangeRecord{DN: target, Type: directory.ChangeModify, Mods: mods}
	}
	cases := []struct {
		name    string
		op      directory.ChangeRecord
		live    *directory.Entry
		invalid bool
	}{
		{"deleting every value", modify(directory.Mod{Op: directory.ModDelete, Name: "sn",
			Values: [][]byte{[]byte("One"), []byte("Two")}}), live, true},
		{"deleting the attribute", modify(directory.Mod{Op: directory.ModDelete, Name: "SN"}), live, true},
		{"replacing with nothing", modify(directory.Mod{Op: directory.ModReplace, Name: "sn"}), live, true},
		{"deleting one of two", modify(directory.Mod{Op: directory.ModDelete, Name: "sn",
			Values: [][]byte{[]byte("One")}}), live, false},
		{"deleting all, then adding one", modify(
			directory.Mod{Op: directory.ModDelete, Name: "sn"},
			directory.Mod{Op: directory.ModAdd, Name: "sn", Values: [][]byte{[]byte("Three")}}), live, false},
		{"an optional attribute", modify(directory.Mod{Op: directory.ModDelete, Name: "description"}), live, false},
		{"no live entry read", modify(directory.Mod{Op: directory.ModDelete, Name: "sn",
			Values: [][]byte{[]byte("One")}}), nil, false},
	}
	for _, c := range cases {
		p := validate(sch, c.op, c.live)
		switch {
		case c.invalid && (p == nil || p.Code != ProblemMissingRequired || p.Attribute != "sn"):
			t.Errorf("%s: got %+v, want missing_required_attribute on sn", c.name, p)
		case !c.invalid && p != nil && p.Code == ProblemMissingRequired:
			t.Errorf("%s: refused as %+v", c.name, p)
		}
	}
}

// Values both servers refuse for their syntax: an empty Directory String, and a
// member that is not a DN. An empty IA5 String is valid, and both accept it.
func TestValuesTheSyntaxCannotHoldAreInvalid(t *testing.T) {
	sch := testSchemaWithGroups(t)
	people := testSchema(t)
	group := dn.MustParse("cn=staff,ou=groups,dc=alder,dc=test")
	person := dn.MustParse("uid=ana,ou=people,dc=alder,dc=test")
	live := directory.NewEntry(person)
	live.Set("objectClass", [][]byte{[]byte("inetOrgPerson")})
	live.Set("cn", [][]byte{[]byte("Ana")})
	live.Set("sn", [][]byte{[]byte("A")})

	add := func(member string) directory.ChangeRecord {
		return directory.ChangeRecord{DN: group, Type: directory.ChangeAdd, Attrs: []directory.Attribute{
			{Name: "objectClass", Values: [][]byte{[]byte("groupOfNames")}},
			{Name: "cn", Values: [][]byte{[]byte("staff")}},
			{Name: "member", Values: [][]byte{[]byte(member)}},
		}}
	}
	modify := func(name, value string) directory.ChangeRecord {
		return directory.ChangeRecord{DN: person, Type: directory.ChangeModify,
			Mods: []directory.Mod{{Op: directory.ModReplace, Name: name, Values: [][]byte{[]byte(value)}}}}
	}
	cases := []struct {
		name string
		got  *Problem
		want ProblemCode
	}{
		{"a member that is not a DN", validate(sch, add("not a dn"), nil), ProblemInvalidDNValue},
		{"a member that is a DN", validate(sch, add("uid=ana,ou=people,dc=alder,dc=test"), nil), ""},
		{"an empty Directory String", validate(people, modify("description", ""), live), ProblemEmptyValue},
		{"an empty IA5 String", validate(people, modify("mail", ""), live), ""},
	}
	for _, tc := range cases {
		switch {
		case tc.want == "" && tc.got != nil:
			t.Errorf("%s: refused as %+v", tc.name, tc.got)
		case tc.want != "" && (tc.got == nil || tc.got.Code != tc.want):
			t.Errorf("%s: got %+v, want %s", tc.name, tc.got, tc.want)
		}
	}

	// Removing a value is the server's to match, whatever its form.
	remove := directory.ChangeRecord{DN: group, Type: directory.ChangeModify,
		Mods: []directory.Mod{{Op: directory.ModDelete, Name: "member", Values: [][]byte{[]byte("not a dn")}}}}
	groupLive := directory.NewEntry(group)
	groupLive.Set("objectClass", [][]byte{[]byte("groupOfNames")})
	groupLive.Set("member", [][]byte{[]byte("not a dn"), []byte("cn=x")})
	if p := validate(sch, remove, groupLive); p != nil {
		t.Errorf("removing a malformed value was refused: %+v", p)
	}

	for in, want := range map[string]string{
		"cn=a,dc=x#'0101'B": "cn=a,dc=x",
		"cn=a,dc=x":         "cn=a,dc=x",
		"cn=a#b,dc=x":       "cn=a#b,dc=x",
	} {
		if got := stripOptionalUID(in); got != want {
			t.Errorf("stripOptionalUID(%q) = %q, want %q", in, got, want)
		}
	}
}
