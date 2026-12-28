package api

import (
	"context"
	"fmt"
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
	stale, _, err := containersMoved(context.Background(), quiet, records, planned)
	if err != nil || len(stale) != 0 {
		t.Fatalf("nothing moved: stale = %v, err = %v", stale, err)
	}
	if got := quiet.asked[1].Limit; got != 2 {
		t.Errorf("the container's search was bounded at %d, want the one child the set removes plus one", got)
	}

	raced := &childrenReader{children: map[string][]dn.DN{ou.Key(): {leaf, late}}}
	stale, _, err = containersMoved(context.Background(), raced, records, planned)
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
	stale, _, err := containersMoved(context.Background(), r,
		records, []*verifiedRead{nil, {entry: &directory.Entry{DN: ou}}, nil})
	if err != nil || len(stale) != 0 || len(r.asked) != 0 {
		t.Fatalf("stale = %v, err = %v, searches = %d; want nothing checked", stale, err, len(r.asked))
	}
}

// The 2026-12-25 final review: a child added while the set deletes the
// leaves passed the check before the run, and the set stopped at the
// container with every leaf gone. The watch looks again as the run goes and
// stops it within a stride of the intruder.
func TestTheWatchStopsASubtreeDeleteSoonAfterAChildAppears(t *testing.T) {
	for _, n := range []int{5, 40, 100} {
		ou := mustDN(t, "ou=race,dc=alder,dc=test")
		var leaves []dn.DN
		var records []directory.ChangeRecord
		var planned []*verifiedRead
		for i := range n {
			leaf := mustDN(t, fmt.Sprintf("cn=l%03d,ou=race,dc=alder,dc=test", i))
			leaves = append(leaves, leaf)
			records = append(records, directory.ChangeRecord{DN: leaf, Type: directory.ChangeDelete})
			planned = append(planned, &verifiedRead{entry: &directory.Entry{DN: leaf}})
		}
		records = append(records, directory.ChangeRecord{DN: ou, Type: directory.ChangeDelete})
		planned = append(planned, &verifiedRead{entry: &directory.Entry{DN: ou}})

		r := &childrenReader{children: map[string][]dn.DN{ou.Key(): append([]dn.DN(nil), leaves...)}}
		stale, watch, err := containersMoved(context.Background(), r, records, planned)
		if err != nil || len(stale) != 0 {
			t.Fatalf("%d leaves: stale = %v, err = %v", n, stale, err)
		}
		before := len(r.asked)
		late := mustDN(t, "cn=late,ou=race,dc=alder,dc=test")
		arrivesAt := n / 2
		stride := max(1, (n+maxContainerChecks-1)/maxContainerChecks)
		stoppedAt := -1
		for i, record := range records {
			if i == arrivesAt {
				r.children[ou.Key()] = append(r.children[ou.Key()], late)
			}
			got, err := watch.before(context.Background(), r, i, record)
			if err != nil {
				t.Fatal(err)
			}
			if got != nil {
				if got.container.Key() != ou.Key() || len(got.children) != 1 || got.children[0].Key() != late.Key() {
					t.Fatalf("%d leaves: appeared = %+v, want %s below %s", n, got, late, ou)
				}
				stoppedAt = i
				break
			}
			kids := r.children[ou.Key()]
			for j, k := range kids {
				if k.Key() == record.DN.Key() {
					r.children[ou.Key()] = append(kids[:j:j], kids[j+1:]...)
					break
				}
			}
		}
		if stoppedAt < arrivesAt || stoppedAt >= arrivesAt+stride {
			t.Errorf("%d leaves: the run stopped at change %d; the child appeared before change %d and the stride is %d",
				n, stoppedAt, arrivesAt, stride)
		}
		if looks := len(r.asked) - before; looks > maxContainerChecks+1 {
			t.Errorf("%d leaves: %d searches while the set ran, more than %d", n, looks, maxContainerChecks+1)
		}
	}
}

// Right before the container's own delete it is looked at once more, and a
// child the set itself created there is not an intruder.
func TestTheWatchLooksRightBeforeTheContainerAndIgnoresTheSetsOwnEntries(t *testing.T) {
	ou := mustDN(t, "ou=race,dc=alder,dc=test")
	leaf := mustDN(t, "cn=l1,ou=race,dc=alder,dc=test")
	mine := mustDN(t, "cn=mine,ou=race,dc=alder,dc=test")
	records := []directory.ChangeRecord{
		{DN: leaf, Type: directory.ChangeDelete},
		{DN: mine, Type: directory.ChangeAdd},
		{DN: ou, Type: directory.ChangeDelete},
	}
	planned := []*verifiedRead{{entry: &directory.Entry{DN: leaf}}, nil, {entry: &directory.Entry{DN: ou}}}
	r := &childrenReader{children: map[string][]dn.DN{ou.Key(): {leaf}}}
	_, watch, err := containersMoved(context.Background(), r, records, planned)
	if err != nil {
		t.Fatal(err)
	}
	r.children[ou.Key()] = []dn.DN{mine}
	if got, err := watch.before(context.Background(), r, 2, records[2]); err != nil || got != nil {
		t.Fatalf("the set's own child was reported: %+v, %v", got, err)
	}
	late := mustDN(t, "cn=late,ou=race,dc=alder,dc=test")
	r.children[ou.Key()] = []dn.DN{mine, late}
	got, err := watch.before(context.Background(), r, 2, records[2])
	if err != nil || got == nil || got.names() != late.String() {
		t.Fatalf("appeared = %+v, %v; want %s", got, err, late)
	}
	if after := watch.appearedBelow(context.Background(), r, ou); after == nil || after.names() != late.String() {
		t.Errorf("after notAllowedOnNonLeaf: %+v, want %s", after, late)
	}
}
