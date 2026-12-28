//go:build conformance

package conformance

import (
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/hazame-hub/alder/internal/api"
	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/schema"
)

// GET /references finds posixGroups that name a person by login.
//
// A memberUid value is "alice", not a DN, so the DN-valued search never found
// one and a delete or rename left the group holding a login nobody had. The
// endpoint now reads the subject's uid and matches memberUid exactly, beside
// the member references it always found. One table for both servers:
// posixGroup is STRUCTURAL on OpenLDAP and AUXILIARY on 389 DS, so the group
// is built from what the schema says, never from which server this is.
func TestReferencesFindPosixGroupsByLogin(t *testing.T) {
	eachServer(t, func(t *testing.T, s server, sess directory.Session) {
		base := writeBase(t, sess, "alder-refs-memberuid")
		sch, err := sess.Schema(ctx(t))
		if err != nil {
			t.Fatalf("schema: %v", err)
		}

		person := "uid=ref-alice," + base.String()
		posix := "cn=ref-posix," + base.String()
		names := "cn=ref-names," + base.String()

		mustApply(t, sess, directory.ChangeRecord{DN: mustDN(t, person), Type: directory.ChangeAdd, Attrs: []directory.Attribute{
			{Name: "objectClass", Values: bs("top", "person", "organizationalPerson", "inetOrgPerson")},
			{Name: "uid", Values: bs("ref-alice")},
			{Name: "cn", Values: bs("Ref Alice")},
			{Name: "sn", Values: bs("Alice")},
		}})

		posixAttrs := []directory.Attribute{
			{Name: "cn", Values: bs("ref-posix")},
			{Name: "gidNumber", Values: bs("59001")},
			// A login that is not the subject's, and the subject's.
			{Name: "memberUid", Values: bs("ref-bob", "ref-alice")},
		}
		if oc := sch.ObjectClass("posixGroup"); oc != nil && oc.Kind == schema.KindAuxiliary {
			// Needs a structural class beside it; its member names the base,
			// not the subject, so it adds no row of its own.
			posixAttrs = append(posixAttrs,
				directory.Attribute{Name: "objectClass", Values: bs("top", "groupOfNames", "posixGroup")},
				directory.Attribute{Name: "member", Values: bs(base.String())})
		} else {
			posixAttrs = append(posixAttrs, directory.Attribute{Name: "objectClass", Values: bs("top", "posixGroup")})
		}
		mustApply(t, sess, directory.ChangeRecord{DN: mustDN(t, posix), Type: directory.ChangeAdd, Attrs: posixAttrs})
		mustApply(t, sess, directory.ChangeRecord{DN: mustDN(t, names), Type: directory.ChangeAdd, Attrs: []directory.Attribute{
			{Name: "objectClass", Values: bs("top", "groupOfNames")},
			{Name: "cn", Values: bs("ref-names")},
			{Name: "member", Values: bs(person)},
		}})

		client, alderBase := alder(t, s)
		lookup := func() map[string]api.Reference {
			res := get(t, client, alderBase+"/references?dn="+url.QueryEscape(person))
			if res.status != http.StatusOK {
				t.Fatalf("%s: GET /references: %d\n%s", s.name, res.status, res.body)
			}
			out := map[string]api.Reference{}
			for _, r := range decodeInto[api.ReferenceList](t, res).References {
				out[strings.ToLower(r.Attribute)+"|"+strings.ToLower(r.Dn)] = r
			}
			return out
		}

		got := lookup()
		uidRow, ok := got["memberuid|"+strings.ToLower(posix)]
		if !ok {
			t.Fatalf("%s: no memberUid row for %s: %+v", s.name, posix, got)
		}
		if uidRow.Value != "ref-alice" {
			t.Errorf("%s: memberUid value is %q, want the stored ref-alice", s.name, uidRow.Value)
		}
		if _, ok := got["member|"+strings.ToLower(names)]; !ok {
			t.Errorf("%s: the member reference from %s is missing: %+v", s.name, names, got)
		}
		if len(got) != 2 {
			t.Errorf("%s: got %d references, want exactly the two: %+v", s.name, len(got), got)
		}

		// Removing the reported value takes the row away: the value is one the
		// directory's own matching rule accepts for a delete.
		mustApply(t, sess, directory.ChangeRecord{DN: mustDN(t, posix), Type: directory.ChangeModify, Mods: []directory.Mod{
			{Op: directory.ModDelete, Name: uidRow.Attribute, Values: bs(uidRow.Value)},
		}})
		if _, still := lookup()["memberuid|"+strings.ToLower(posix)]; still {
			t.Errorf("%s: the memberUid row survived deleting its value", s.name)
		}
	})
}
