package api

import (
	"context"
	"testing"

	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/dn"
)

// childrenReader answers a one-level search with the children it was given
// for that parent, and nothing else.
type childrenReader struct {
	directory.Reader
	children map[string][]dn.DN
	asked    []directory.SearchRequest
}

func (c *childrenReader) Search(_ context.Context, req directory.SearchRequest) (*directory.SearchResult, error) {
	c.asked = append(c.asked, req)
	out := &directory.SearchResult{}
	for _, d := range c.children[req.BaseDN.Key()] {
		if len(out.Entries) == req.Limit {
			out.Truncated = true
			break
		}
		out.Entries = append(out.Entries, &directory.Entry{DN: d})
	}
	return out, nil
}

func TestContainersMovedRefusesASubtreeDeleteWhoseContainerGainedAChild(t *testing.T) {
	ou := mustDN(t, "ou=race,dc=alder,dc=test")
	leaf := mustDN(t, "cn=l1,ou=race,dc=alder,dc=test")
	late := mustDN(t, "cn=late,ou=race,dc=alder,dc=test")
	records := []directory.ChangeRecord{
		{DN: leaf, Type: directory.ChangeDelete},
		{DN: ou, Type: directory.ChangeDelete},
	}
	planned := []*verifiedRead{{entry: &directory.Entry{DN: leaf}}, {entry: &directory.Entry{DN: ou}}}

	quiet := &childrenReader{children: map[string][]dn.DN{ou.Key(): {leaf}}}
	stale, err := containersMoved(context.Background(), quiet, records, planned)
	if err != nil || len(stale) != 0 {
		t.Fatalf("nothing moved: stale = %v, err = %v", stale, err)
	}
	if got := quiet.asked[1].Limit; got != 2 {
		t.Errorf("the container's search was bounded at %d, want the one child the set removes plus one", got)
	}

	raced := &childrenReader{children: map[string][]dn.DN{ou.Key(): {leaf, late}}}
	stale, err = containersMoved(context.Background(), raced, records, planned)
	if err != nil {
		t.Fatal(err)
	}
	if len(stale) != 1 || stale[0].Index != 1 {
		t.Fatalf("stale = %v, want the container at index 1", stale)
	}
}

func TestContainersMovedSkipsUnplannedDeletesAndEntriesTheSetCreates(t *testing.T) {
	ou := mustDN(t, "ou=new,dc=alder,dc=test")
	other := mustDN(t, "cn=x,dc=alder,dc=test")
	records := []directory.ChangeRecord{
		{DN: ou, Type: directory.ChangeAdd},
		{DN: ou, Type: directory.ChangeDelete},
		{DN: other, Type: directory.ChangeDelete},
	}
	r := &childrenReader{children: map[string][]dn.DN{
		ou.Key():    {mustDN(t, "cn=a,ou=new,dc=alder,dc=test")},
		other.Key(): {mustDN(t, "cn=b,cn=x,dc=alder,dc=test")},
	}}
	stale, err := containersMoved(context.Background(), r,
		records, []*verifiedRead{nil, {entry: &directory.Entry{DN: ou}}, nil})
	if err != nil || len(stale) != 0 || len(r.asked) != 0 {
		t.Fatalf("stale = %v, err = %v, searches = %d; want nothing checked", stale, err, len(r.asked))
	}
}
