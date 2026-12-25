package plan

import (
	"testing"

	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/dn"
	"github.com/hazame-hub/alder/internal/schema"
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

func posixTestSchema(t *testing.T) *schema.Schema {
	t.Helper()
	sch := schema.Load("cn=subschema", map[string][]string{
		schema.AttrObjectClasses: {
			"( 2.5.6.0 NAME 'top' ABSTRACT MUST objectClass )",
			"( 2.5.6.6 NAME 'person' SUP top STRUCTURAL MUST ( sn $ cn ) MAY description )",
			"( 2.5.6.5 NAME 'organizationalUnit' SUP top STRUCTURAL MUST ou MAY description )",
			"( 1.3.6.1.1.1.2.0 NAME 'posixAccount' SUP top AUXILIARY " +
				"MUST ( cn $ uid $ uidNumber $ gidNumber $ homeDirectory ) )",
		},
		schema.AttrAttributeTypes: {
			"( 2.5.4.0 NAME 'objectClass' SYNTAX 1.3.6.1.4.1.1466.115.121.1.38 )",
			"( 2.5.4.3 NAME 'cn' SYNTAX 1.3.6.1.4.1.1466.115.121.1.15 )",
			"( 2.5.4.4 NAME 'sn' SYNTAX 1.3.6.1.4.1.1466.115.121.1.15 )",
			"( 2.5.4.11 NAME 'ou' SYNTAX 1.3.6.1.4.1.1466.115.121.1.15 )",
			"( 2.5.4.13 NAME 'description' SYNTAX 1.3.6.1.4.1.1466.115.121.1.15 )",
			"( 0.9.2342.19200300.100.1.1 NAME 'uid' SYNTAX 1.3.6.1.4.1.1466.115.121.1.15 )",
			"( 1.3.6.1.1.1.1.0 NAME 'uidNumber' SYNTAX 1.3.6.1.4.1.1466.115.121.1.27 SINGLE-VALUE )",
			"( 1.3.6.1.1.1.1.1 NAME 'gidNumber' SYNTAX 1.3.6.1.4.1.1466.115.121.1.27 SINGLE-VALUE )",
			"( 1.3.6.1.1.1.1.3 NAME 'homeDirectory' SYNTAX 1.3.6.1.4.1.1466.115.121.1.26 SINGLE-VALUE )",
		},
	})
	if len(sch.Errors) != 0 {
		t.Fatalf("the test schema does not parse: %v", sch.Errors)
	}
	return sch
}

func values(vs ...string) [][]byte {
	out := make([][]byte, len(vs))
	for i, v := range vs {
		out[i] = []byte(v)
	}
	return out
}

// Integer syntax: the rule both servers share, measured on the harness.
func TestAnIntegerValueMustBeAnRFC4517Integer(t *testing.T) {
	sch := posixTestSchema(t)
	target := mustParse(t, "cn=p,ou=people,dc=alder,dc=test")
	live := directory.NewEntry(target)
	live.Set("objectClass", values("top", "person", "posixAccount"))
	for v, ok := range map[string]bool{
		"0": true, "5": true, "-5": true, "99999999999999999999999": true,
		"abc": false, "007": false, "-0": false, "+5": false, " 5": false, "5 ": false, "1e3": false, "-": false,
	} {
		op := directory.ChangeRecord{DN: target, Type: directory.ChangeModify,
			Mods: []directory.Mod{{Op: directory.ModReplace, Name: "uidNumber", Values: values(v)}}}
		p := validate(sch, op, live)
		if ok && p != nil {
			t.Errorf("%q refused: %+v", v, p)
		}
		if !ok && (p == nil || p.Code != ProblemInvalidIntegerValue) {
			t.Errorf("%q: %+v, want invalid_integer_value", v, p)
		}
	}
}

// A modify of objectClass is judged against the whole entry.
func TestAnObjectClassChangeIsJudgedAgainstTheWholeEntry(t *testing.T) {
	sch := posixTestSchema(t)
	target := mustParse(t, "cn=p,ou=people,dc=alder,dc=test")
	live := directory.NewEntry(target)
	live.Set("objectClass", values("top", "person"))
	live.Set("cn", values("p"))
	live.Set("sn", values("P"))
	live.Set("description", values("kept"))

	toOU := directory.ChangeRecord{DN: target, Type: directory.ChangeModify, Mods: []directory.Mod{
		{Op: directory.ModReplace, Name: "objectClass", Values: values("top", "organizationalUnit")},
		{Op: directory.ModAdd, Name: "ou", Values: values("x")},
	}}
	if p := validate(sch, toOU, live); p == nil || p.Code != ProblemAttributeNotPermitted {
		t.Errorf("replacing person with organizationalUnit, leaving cn and sn: %+v, want attribute_not_permitted", p)
	}

	addPosix := directory.ChangeRecord{DN: target, Type: directory.ChangeModify, Mods: []directory.Mod{
		{Op: directory.ModAdd, Name: "objectClass", Values: values("posixAccount")},
		{Op: directory.ModAdd, Name: "uid", Values: values("p")},
	}}
	if p := validate(sch, addPosix, live); p == nil || p.Code != ProblemMissingRequired {
		t.Errorf("adding posixAccount without uidNumber: %+v, want missing_required_attribute", p)
	}

	whole := directory.ChangeRecord{DN: target, Type: directory.ChangeModify, Mods: []directory.Mod{
		{Op: directory.ModAdd, Name: "objectClass", Values: values("posixAccount")},
		{Op: directory.ModAdd, Name: "uid", Values: values("p")},
		{Op: directory.ModAdd, Name: "uidNumber", Values: values("10")},
		{Op: directory.ModAdd, Name: "gidNumber", Values: values("10")},
		{Op: directory.ModAdd, Name: "homeDirectory", Values: values("/home/p")},
	}}
	if p := validate(sch, whole, live); p != nil {
		t.Errorf("adding posixAccount with everything it needs: %+v", p)
	}

	// An attribute the old classes required but this bind cannot read is not
	// called missing.
	hidden := directory.NewEntry(target)
	hidden.Set("objectClass", values("top", "person"))
	hidden.Set("cn", values("p"))
	keep := directory.ChangeRecord{DN: target, Type: directory.ChangeModify, Mods: []directory.Mod{
		{Op: directory.ModAdd, Name: "objectClass", Values: values("posixAccount")},
		{Op: directory.ModAdd, Name: "uid", Values: values("p")},
		{Op: directory.ModAdd, Name: "uidNumber", Values: values("10")},
		{Op: directory.ModAdd, Name: "gidNumber", Values: values("10")},
		{Op: directory.ModAdd, Name: "homeDirectory", Values: values("/home/p")},
	}}
	if p := validate(sch, keep, hidden); p != nil {
		t.Errorf("sn unreadable but required before the change: %+v", p)
	}
}

// Removing an auxiliary class together with the MUST attributes it brought:
// every attribute taken away entirely is gone, so the classes left need not
// permit it. Before, this planned invalid in every order.
func TestRemovingAnAuxiliaryClassWithItsAttributesIsValid(t *testing.T) {
	sch := posixTestSchema(t)
	target := mustParse(t, "cn=p,ou=people,dc=alder,dc=test")
	live := directory.NewEntry(target)
	live.Set("objectClass", values("top", "person", "posixAccount"))
	live.Set("cn", values("p"))
	live.Set("sn", values("P"))
	live.Set("uid", values("p"))
	live.Set("uidNumber", values("10"))
	live.Set("gidNumber", values("10"))
	live.Set("homeDirectory", values("/home/p"))

	drop := directory.ChangeRecord{DN: target, Type: directory.ChangeModify, Mods: []directory.Mod{
		{Op: directory.ModDelete, Name: "objectClass", Values: values("posixAccount")},
		{Op: directory.ModDelete, Name: "uid"},
		{Op: directory.ModDelete, Name: "uidNumber"},
		{Op: directory.ModDelete, Name: "gidNumber"},
		{Op: directory.ModDelete, Name: "homeDirectory"},
	}}
	if p := validate(sch, drop, live); p != nil {
		t.Errorf("removing posixAccount with its attributes: %+v, want valid", p)
	}

	// Leaving one of them behind is still refused.
	half := directory.ChangeRecord{DN: target, Type: directory.ChangeModify, Mods: []directory.Mod{
		{Op: directory.ModDelete, Name: "objectClass", Values: values("posixAccount")},
		{Op: directory.ModDelete, Name: "uidNumber"},
		{Op: directory.ModDelete, Name: "gidNumber"},
		{Op: directory.ModDelete, Name: "homeDirectory"},
	}}
	if p := validate(sch, half, live); p == nil || p.Code != ProblemAttributeNotPermitted {
		t.Errorf("removing posixAccount but keeping uid: %+v, want attribute_not_permitted", p)
	}
}

// deleteOldRdn removing the only value of a required attribute.
func TestARenameThatDropsARequiredNamingValueIsInvalid(t *testing.T) {
	sch := posixTestSchema(t)
	from := mustParse(t, "cn=mv+sn=rdn,ou=people,dc=alder,dc=test")
	live := directory.NewEntry(from)
	live.Set("objectClass", values("top", "person"))
	live.Set("cn", values("mv"))
	live.Set("sn", values("rdn"))

	drop := directory.ChangeRecord{DN: from, Type: directory.ChangeModRDN, NewRDN: "cn=renamed", DeleteOldRDN: true}
	if p := renameProblem(sch, drop, live); p == nil || p.Code != ProblemMissingRequired || p.Attribute != "sn" {
		t.Errorf("dropping the only sn: %+v, want missing_required_attribute sn", p)
	}
	if p := renameProblem(sch, drop, func() *directory.Entry {
		e := directory.NewEntry(from)
		e.Set("objectClass", values("top", "person"))
		e.Set("sn", values("rdn", "other"))
		return e
	}()); p != nil {
		t.Errorf("sn keeps another value: %+v", p)
	}
	stillNamed := directory.ChangeRecord{DN: from, Type: directory.ChangeModRDN, NewRDN: "cn=renamed+sn=rdn", DeleteOldRDN: true}
	if p := renameProblem(sch, stillNamed, live); p != nil {
		t.Errorf("the new RDN keeps sn: %+v", p)
	}
}
