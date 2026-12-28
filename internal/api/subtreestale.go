package api

import (
	"context"
	"fmt"
	"strings"

	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/dn"
	"github.com/hazame-hub/alder/internal/filter"
)

// containersMoved re-checks, before the first change of a set runs, that every
// planned delete in it still deletes a leaf by the time it is reached: the
// entry's children in the directory now must all be removed by changes earlier
// in the same set.
//
// A delete's baseline binds the entry, not its children (plan.dependsOn says
// why), and the plan's has_children check runs at plan time only. A child
// added from elsewhere between plan and apply therefore passed every check,
// and the set stopped at its container with notAllowedOnNonLeaf after the
// leaves below it were already gone -- the state the subtree delete exists to
// avoid, reached through it. One one-level "1.1" search per planned delete,
// bounded at the number of children the set removes plus one, turns that into
// the refusal a moved baseline gets: the whole set, nothing written.
//
// Only a delete that carries a verified baseline is checked: an unplanned one
// promised nothing. A delete of an entry an earlier change creates or moves
// into place is skipped, because what will be below it then is not what the
// directory holds now, and the plan's overlay already decided it.
//
// It narrows the window to the time between this check and the write, and the
// watch it returns narrows it again while the set runs (subtreeWatch). Neither
// closes it: LDAP has no transaction across entries.
func containersMoved(
	ctx context.Context,
	conn directory.Reader,
	records []directory.ChangeRecord,
	reads []*verifiedRead,
) ([]ErrorAffected, *subtreeWatch, error) {
	rs := removals{at: map[string]bool{}, under: map[string]map[string]bool{}}
	arrived := map[string]bool{} // entries an earlier change puts somewhere
	watch := &subtreeWatch{containers: map[string]*watchedContainer{}, created: map[string]bool{}}
	var stale []ErrorAffected
	for i, record := range records {
		key := record.DN.Key()
		switch record.Type {
		case directory.ChangeDelete:
			if i < len(reads) && reads[i] != nil && reads[i].entry != nil && !arrived[key] {
				ok, err := childrenAllRemoved(ctx, conn, record.DN, rs)
				if err != nil {
					return nil, nil, fmt.Errorf("checking the children of %s before the set runs: %w", record.DN, err)
				}
				if !ok {
					stale = append(stale, ErrorAffected{Index: i, Dn: record.DN.String()})
				}
				watch.add(i, record.DN, rs.under[key])
			}
			rs.add(record.DN)
			delete(arrived, key)
		case directory.ChangeModRDN:
			target, err := record.Target()
			if err != nil {
				continue
			}
			rs.add(record.DN)
			delete(arrived, key)
			arrived[target.Key()] = true
			rs.remove(target)
			watch.created[target.Key()] = true
		case directory.ChangeAdd:
			arrived[key] = true
			rs.remove(record.DN)
			watch.created[key] = true
		}
	}
	return stale, watch, nil
}

// removals is the set of entries earlier changes take away from where they
// stand, indexed by parent so a container's share is one lookup.
type removals struct {
	at    map[string]bool
	under map[string]map[string]bool
}

func (r removals) add(d dn.DN) {
	if k := d.Key(); !r.at[k] {
		r.at[k] = true
		p := d.Parent().Key()
		if r.under[p] == nil {
			r.under[p] = map[string]bool{}
		}
		r.under[p][k] = true
	}
}

func (r removals) remove(d dn.DN) {
	if k := d.Key(); r.at[k] {
		delete(r.at, k)
		delete(r.under[d.Parent().Key()], k)
	}
}

// childrenAllRemoved reports whether every child the directory holds under
// parent now is one an earlier change removes.
func childrenAllRemoved(ctx context.Context, conn directory.Reader, parent dn.DN, rs removals) (bool, error) {
	res, err := conn.Search(ctx, directory.SearchRequest{
		BaseDN:     parent,
		Scope:      directory.ScopeOneLevel,
		Filter:     filter.Present("objectClass"),
		Attributes: []string{"1.1"},
		// One more than the set removes: with that many back, at least one
		// is a child nothing in the set takes away.
		Limit: len(rs.under[parent.Key()]) + 1,
	})
	if err != nil {
		return false, err
	}
	for _, e := range res.Entries {
		if !rs.at[e.DN.Key()] {
			return false, nil
		}
	}
	return true, nil
}

// --- while the set runs -------------------------------------------------------
//
// The check above runs once, before the first change. A child added while the
// set is deleting the leaves of a subtree still passed it, and the set stopped
// at the container with notAllowedOnNonLeaf -- in 2 of 10 tight races on the
// harness OpenLDAP (the 2026-12-25 final review), with every leaf before it
// gone. Nothing in LDAP closes that: a delete's guard is about its own entry,
// and adding a child changes nothing an assertion on the parent could see
// (OpenLDAP does not move a parent's entryCSN when a child is added). What can
// be done is to look again, at the points where looking is cheapest and the
// loss is still smallest, and stop there:
//
//   - before each delete or move of a child of a container the set deletes
//     later, every stride children -- every child for up to 32, otherwise
//     about 32 times in all -- so the leaves deleted after an intruder
//     appears are at most a stride;
//   - right before the container's own delete, which with its children gone
//     costs a search that returns nothing.
//
// A container whose delete still meets notAllowedOnNonLeaf -- the child
// arrived in the milliseconds after the last look -- is reported the same way,
// naming what appeared. Each look is a one-level search for no attributes,
// bounded at the children the set removes there plus one.

// maxContainerChecks bounds how many times a container is looked at while its
// children are deleted, so a container of ten thousand children costs about
// thirty-two bounded searches, not ten thousand.
const maxContainerChecks = 32

// appearedShown is how many intruding children an outcome names.
const appearedShown = 3

// subtreeWatch is what containersMoved saw, kept for the run.
type subtreeWatch struct {
	containers map[string]*watchedContainer
	// created are the entries the set itself adds or moves into place: a
	// child the set put there did not appear from elsewhere.
	created map[string]bool
}

type watchedContainer struct {
	dn    dn.DN
	index int
	// expected are the children the set removes before the container's
	// delete.
	expected map[string]bool
	stride   int
	seen     int
}

func (w *subtreeWatch) add(index int, container dn.DN, expected map[string]bool) {
	if len(expected) == 0 {
		// A leaf when planned, and a leaf the check before the run found:
		// looking below every leaf again would double the searches of a
		// subtree delete for the rarest case. A child that lands there is
		// what notAllowedOnNonLeaf reports, named by appearedBelow.
		return
	}
	copied := make(map[string]bool, len(expected))
	for k := range expected {
		copied[k] = true
	}
	w.containers[container.Key()] = &watchedContainer{
		dn: container, index: index, expected: copied,
		stride: max(1, (len(copied)+maxContainerChecks-1)/maxContainerChecks),
	}
}

// subtreeAppeared is a container that gained children while the set ran.
type subtreeAppeared struct {
	container dn.DN
	children  []dn.DN
}

// before looks at the containers change i is about to take a child from, or
// is about to delete, and reports the first that has gained a child.
func (w *subtreeWatch) before(ctx context.Context, conn directory.Reader, i int, record directory.ChangeRecord) (*subtreeAppeared, error) {
	if w == nil || len(w.containers) == 0 {
		return nil, nil
	}
	switch record.Type {
	case directory.ChangeDelete, directory.ChangeModRDN:
	default:
		return nil, nil
	}
	if c := w.containers[record.DN.Parent().Key()]; c != nil && c.index > i {
		due := c.seen%c.stride == 0
		c.seen++
		if due {
			if got, err := w.look(ctx, conn, c); got != nil || err != nil {
				return got, err
			}
		}
	}
	if record.Type == directory.ChangeDelete {
		if c := w.containers[record.DN.Key()]; c != nil && c.index == i {
			return w.look(ctx, conn, c)
		}
	}
	return nil, nil
}

// look searches one container for a child neither the set removes nor the set
// created.
func (w *subtreeWatch) look(ctx context.Context, conn directory.Reader, c *watchedContainer) (*subtreeAppeared, error) {
	res, err := conn.Search(ctx, directory.SearchRequest{
		BaseDN:     c.dn,
		Scope:      directory.ScopeOneLevel,
		Filter:     filter.Present("objectClass"),
		Attributes: []string{"1.1"},
		Limit:      len(c.expected) + appearedShown,
	})
	if err != nil {
		return nil, fmt.Errorf("checking the children of %s while the set runs: %w", c.dn, err)
	}
	return w.intruders(c.dn, c.expected, res.Entries), nil
}

// appearedBelow names the children found below a container whose delete the
// directory refused as not a leaf: the race the looks did not catch.
func (w *subtreeWatch) appearedBelow(ctx context.Context, conn directory.Reader, container dn.DN) *subtreeAppeared {
	res, err := conn.Search(ctx, directory.SearchRequest{
		BaseDN:     container,
		Scope:      directory.ScopeOneLevel,
		Filter:     filter.Present("objectClass"),
		Attributes: []string{"1.1"},
		Limit:      appearedShown,
	})
	if err != nil || res == nil {
		return nil
	}
	var expected map[string]bool
	if w != nil {
		if c := w.containers[container.Key()]; c != nil {
			expected = c.expected
		}
	}
	return w.intruders(container, expected, res.Entries)
}

func (w *subtreeWatch) intruders(container dn.DN, expected map[string]bool, entries []*directory.Entry) *subtreeAppeared {
	var out *subtreeAppeared
	for _, e := range entries {
		k := e.DN.Key()
		if expected[k] || (w != nil && w.created[k]) {
			continue
		}
		if out == nil {
			out = &subtreeAppeared{container: container}
		}
		if len(out.children) < appearedShown {
			out.children = append(out.children, e.DN)
		}
	}
	return out
}

// names lists the children that appeared, for a message.
func (a *subtreeAppeared) names() string {
	parts := make([]string, 0, len(a.children))
	for _, c := range a.children {
		parts = append(parts, c.String())
	}
	return strings.Join(parts, ", ")
}
