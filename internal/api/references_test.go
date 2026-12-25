package api

import (
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/dn"
)

// The failure that matters here is under-reporting.
//
// A reference this misses is a reference nobody is warned about before deleting
// the entry it points at, and the deletion then leaves a group holding a DN
// that resolves to nothing. So every case below is a stored value that is the
// subject, spelled in a way a string comparison would miss.

func mustParse(t *testing.T, s string) dn.DN {
	t.Helper()
	d, err := dn.Parse(s)
	if err != nil {
		t.Fatalf("parsing %q: %v", s, err)
	}
	return d
}

func entryWith(t *testing.T, at string, values ...string) *directory.Entry {
	t.Helper()
	e := directory.NewEntry(mustParse(t, "cn=group,ou=groups,dc=alder,dc=test"))
	raw := make([][]byte, 0, len(values))
	for _, v := range values {
		raw = append(raw, []byte(v))
	}
	e.Set(at, raw)
	return e
}

func TestReferencesAreComparedAsDNsNotStrings(t *testing.T) {
	subject := mustParse(t, "uid=alice,ou=people,dc=alder,dc=test")

	for _, tc := range []struct {
		name  string
		value string
		want  bool
	}{
		{"exactly as written", "uid=alice,ou=people,dc=alder,dc=test", true},
		// A directory is free to return a different case for the attribute
		// names in a DN, and it is the same entry.
		{"different case in the attribute names", "UID=alice,OU=people,DC=alder,DC=test", true},
		{"spaces after the commas", "uid=alice, ou=people, dc=alder, dc=test", true},
		// uniqueMember's syntax appends an optional UID that is not part of
		// the DN. The entry being named is the same entry.
		{"a uniqueMember with a UID suffix", "uid=alice,ou=people,dc=alder,dc=test#'01'B", true},
		{"somebody else", "uid=bob,ou=people,dc=alder,dc=test", false},
		{"a prefix of the subject", "ou=people,dc=alder,dc=test", false},
		{"not a DN at all", "alice", false},
		{"empty", "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := referencesSubject(tc.value, subject); got != tc.want {
				t.Errorf("referencesSubject(%q) = %v, want %v", tc.value, got, tc.want)
			}
		})
	}
}

func TestMatchReferencesReportsTheAttributeEachOneUses(t *testing.T) {
	subject := mustParse(t, "uid=alice,ou=people,dc=alder,dc=test")
	attrs := []string{"member", "owner", "uniqueMember"}

	entries := []*directory.Entry{
		entryWith(t, "member", "uid=bob,ou=people,dc=alder,dc=test", subject.String()),
		entryWith(t, "owner", subject.String()),
	}
	got := matchReferences(entries, subject, attrs)
	if len(got) != 2 {
		t.Fatalf("got %d references, want 2: %+v", len(got), got)
	}
	// Removing one means deleting a value of a named attribute, so the name is
	// the load-bearing half of the answer.
	if got[0].Attribute != "member" || got[1].Attribute != "owner" {
		t.Errorf("attributes are %q and %q, want member and owner",
			got[0].Attribute, got[1].Attribute)
	}
}

// One entry can name the subject twice — a group holding somebody as both a
// member and its owner — and each is a separate thing to remove.
func TestOneEntryCanReferenceBySeveralAttributes(t *testing.T) {
	subject := mustParse(t, "uid=alice,ou=people,dc=alder,dc=test")
	e := entryWith(t, "member", subject.String())
	e.Set("owner", [][]byte{[]byte(subject.String())})

	got := matchReferences([]*directory.Entry{e}, subject, []string{"member", "owner"})
	if len(got) != 2 {
		t.Fatalf("got %d rows, want one per attribute: %+v", len(got), got)
	}
	if got[0].Dn != got[1].Dn {
		t.Error("the two rows should be the same entry")
	}
}

// The same attribute holding the subject twice is still one thing to remove.
func TestARepeatedValueIsReportedOnce(t *testing.T) {
	subject := mustParse(t, "uid=alice,ou=people,dc=alder,dc=test")
	e := entryWith(t, "member", subject.String(), "UID=alice,OU=people,DC=alder,DC=test")
	got := matchReferences([]*directory.Entry{e}, subject, []string{"member"})
	if len(got) != 1 {
		t.Errorf("got %d rows for one attribute, want 1: %+v", len(got), got)
	}
}

// The server's spelling of an attribute name is its own; the lookup must fold.
func TestTheAttributeLookupFoldsCase(t *testing.T) {
	subject := mustParse(t, "uid=alice,ou=people,dc=alder,dc=test")
	e := entryWith(t, "MEMBER", subject.String())
	got := matchReferences([]*directory.Entry{e}, subject, []string{"member"})
	if len(got) != 1 {
		t.Fatalf("got %d rows; the server returned MEMBER and member was asked for", len(got))
	}
	// Reported in the spelling that was asked for, which is the schema's.
	if got[0].Attribute != "member" {
		t.Errorf("attribute is %q, want the canonical member", got[0].Attribute)
	}
}

// The removal is a delete of a value, so the value has to come back exactly as
// the directory holds it. uniqueMemberMatch compares the UID part as well, and
// a delete of the bare DN would match nothing while reporting success.
func TestTheStoredValueIsReportedVerbatim(t *testing.T) {
	subject := mustParse(t, "uid=alice,ou=people,dc=alder,dc=test")
	stored := "UID=alice,OU=people,DC=alder,DC=test#'01'B"
	e := entryWith(t, "uniqueMember", stored)

	got := matchReferences([]*directory.Entry{e}, subject, []string{"uniqueMember"})
	if len(got) != 1 {
		t.Fatalf("got %d rows, want 1", len(got))
	}
	if got[0].Value != stored {
		t.Errorf("value is %q, want the stored %q", got[0].Value, stored)
	}
}

func TestNoReferencesIsAnEmptyListNotNil(t *testing.T) {
	subject := mustParse(t, "uid=alice,ou=people,dc=alder,dc=test")
	got := matchReferences(nil, subject, []string{"member"})
	if got == nil {
		t.Error("got nil; an empty list serialises as [] and nil as null")
	}
	if len(got) != 0 {
		t.Errorf("got %d rows from no entries", len(got))
	}
}

// The search has to start from a suffix that contains the subject. Starting
// from the subject itself would find only the subject, and a reference points
// down from somewhere else in the tree.
func TestReferenceSearchBasePicksTheContainingContext(t *testing.T) {
	caps := directory.Capabilities{
		NamingContexts: []string{"dc=other,dc=test", "dc=alder,dc=test"},
	}
	base, name := referenceSearchBase(caps, mustParse(t, "uid=alice,ou=people,dc=alder,dc=test"))
	if name != "dc=alder,dc=test" {
		t.Errorf("searched %q, want the context containing the subject", name)
	}
	if base.IsEmpty() {
		t.Error("no base was chosen")
	}

	// An entry outside every naming context — the schema entry, say — gets no
	// search rather than a search of a suffix that does not contain it.
	outside, _ := referenceSearchBase(caps, mustParse(t, "cn=schema"))
	if !outside.IsEmpty() {
		t.Errorf("got base %v for an entry outside every naming context", outside)
	}
}

// A posixGroup names its members by login. The match is exact, as
// memberUid's caseExactIA5Match is, and the value comes back verbatim.
func TestMemberUidMatchesTheSubjectsLogin(t *testing.T) {
	subject := mustParse(t, "uid=alice,ou=people,dc=alder,dc=test")
	posix := entryWith(t, "memberUid", "bob", "alice")
	other := entryWith(t, "memberUid", "Alice")
	other.DN = mustParse(t, "cn=other,ou=groups,dc=alder,dc=test")

	got := matchReferences([]*directory.Entry{posix, other}, subject, []string{"member", "memberUid"},
		uidMatch{attr: "memberUid", uids: []string{"alice"}})
	if len(got) != 1 {
		t.Fatalf("got %d rows, want only the exact login: %+v", len(got), got)
	}
	if got[0].Attribute != "memberUid" || got[0].Value != "alice" {
		t.Errorf("row is %+v, want memberUid alice", got[0])
	}
}

// Without logins to look for, memberUid matches nothing: a login is not a DN.
func TestMemberUidWithoutLoginsMatchesNothing(t *testing.T) {
	subject := mustParse(t, "uid=alice,ou=people,dc=alder,dc=test")
	got := matchReferences([]*directory.Entry{entryWith(t, "memberUid", "alice")}, subject, []string{"memberUid"})
	if len(got) != 0 {
		t.Errorf("got %+v, want nothing", got)
	}
}

// The endpoint reads the subject's uid and asks for groups holding it as a
// memberUid beside the DN-valued references.
func TestTheReferencesEndpointFindsPosixGroupsByLogin(t *testing.T) {
	alice := entryFixture(t)
	posix := directory.NewEntry(mustParse(t, "cn=devs,ou=groups,dc=alder,dc=test"))
	posix.Set("objectClass", [][]byte{[]byte("top"), []byte("posixGroup")})
	posix.Set("memberUid", [][]byte{[]byte("alice"), []byte("bob")})
	names := directory.NewEntry(mustParse(t, "cn=admins,ou=groups,dc=alder,dc=test"))
	names.Set("member", [][]byte{[]byte(alice.DN.String())})

	fake := &fakeSession{
		caps: defaultCaps(), sch: testSchema(t),
		byDN:    map[string]*directory.Entry{strings.ToLower(alice.DN.String()): alice},
		entries: []*directory.Entry{posix, names},
	}
	rig := newRig(t, Config{}, fake)
	res := rig.do(t, http.MethodGet, "/api/v1/references?dn="+url.QueryEscape(alice.DN.String()), nil)
	if res.Status != http.StatusOK {
		t.Fatalf("status %d\n%s", res.Status, res.Body)
	}
	out := decode[ReferenceList](t, res)
	byAttr := map[string]string{}
	for _, r := range out.References {
		byAttr[r.Attribute] = r.Dn
	}
	if byAttr["memberUid"] != "cn=devs,ou=groups,dc=alder,dc=test" {
		t.Errorf("memberUid row missing: %+v", out.References)
	}
	if byAttr["member"] != "cn=admins,ou=groups,dc=alder,dc=test" {
		t.Errorf("member row missing: %+v", out.References)
	}
	rendered, err := fake.last().Filter.Render()
	if err != nil || !strings.Contains(rendered, "(memberUid=alice)") {
		t.Errorf("the search filter %q (%v) does not ask for memberUid=alice", rendered, err)
	}
}

// A subject that is already gone contributes no logins, and the DN-valued
// references are still answered.
func TestReferencesToAMissingSubjectStillAnswer(t *testing.T) {
	fake := &fakeSession{
		caps: defaultCaps(), sch: testSchema(t),
		byDN: map[string]*directory.Entry{},
	}
	rig := newRig(t, Config{}, fake)
	res := rig.do(t, http.MethodGet, "/api/v1/references?dn="+url.QueryEscape("uid=gone,ou=people,dc=alder,dc=test"), nil)
	if res.Status != http.StatusOK {
		t.Fatalf("status %d\n%s", res.Status, res.Body)
	}
	rendered, _ := fake.last().Filter.Render()
	if strings.Contains(rendered, "memberUid") {
		t.Errorf("asked for memberUid with no login to ask about: %s", rendered)
	}
}

// NEW-2: a reference that is the last value of a required attribute cannot be
// removed by deleting the value, and says so.
func TestALastRequiredReferenceIsFlagged(t *testing.T) {
	sch := testSchema(t)
	subject := mustParse(t, "uid=alice,ou=people,dc=alder,dc=test")
	only := entryWith(t, "member", subject.String())
	only.Set("objectClass", [][]byte{[]byte("top"), []byte("groupOfNames")})
	shared := directory.NewEntry(mustParse(t, "cn=shared,ou=groups,dc=alder,dc=test"))
	shared.Set("objectClass", [][]byte{[]byte("top"), []byte("groupOfNames")})
	shared.Set("member", [][]byte{[]byte(subject.String()), []byte("uid=bob,ou=people,dc=alder,dc=test")})
	entries := []*directory.Entry{only, shared}

	refs := matchReferences(entries, subject, []string{"member"})
	markLastRequired(refs, entries, sch, subject, uidMatch{})
	got := map[string]bool{}
	for _, r := range refs {
		got[r.Dn] = r.LastRequiredValue != nil && *r.LastRequiredValue
	}
	if !got[only.DN.String()] {
		t.Errorf("the group whose only member is the subject is not flagged")
	}
	if got[shared.DN.String()] {
		t.Errorf("a group with another member is flagged")
	}
}
