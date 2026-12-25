package api

import (
	"context"
	"fmt"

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
// It narrows the window to the time between this check and the write. It does
// not close it: LDAP has no transaction across entries.
func containersMoved(
	ctx context.Context,
	conn directory.Reader,
	records []directory.ChangeRecord,
	reads []*verifiedRead,
) ([]ErrorAffected, error) {
	rs := removals{at: map[string]bool{}, under: map[string]int{}}
	arrived := map[string]bool{} // entries an earlier change puts somewhere
	var stale []ErrorAffected
	for i, record := range records {
		key := record.DN.Key()
		switch record.Type {
		case directory.ChangeDelete:
			if i < len(reads) && reads[i] != nil && reads[i].entry != nil && !arrived[key] {
				ok, err := childrenAllRemoved(ctx, conn, record.DN, rs)
				if err != nil {
					return nil, fmt.Errorf("checking the children of %s before the set runs: %w", record.DN, err)
				}
				if !ok {
					stale = append(stale, ErrorAffected{Index: i, Dn: record.DN.String()})
				}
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
		case directory.ChangeAdd:
			arrived[key] = true
			rs.remove(record.DN)
		}
	}
	return stale, nil
}

// removals is the set of entries earlier changes take away from where they
// stand, with a count per parent so a container's share is one lookup.
type removals struct {
	at    map[string]bool
	under map[string]int
}

func (r removals) add(d dn.DN) {
	if k := d.Key(); !r.at[k] {
		r.at[k] = true
		r.under[d.Parent().Key()]++
	}
}

func (r removals) remove(d dn.DN) {
	if k := d.Key(); r.at[k] {
		delete(r.at, k)
		r.under[d.Parent().Key()]--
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
		Limit: rs.under[parent.Key()] + 1,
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
