package plan

import (
	"context"
	"strings"

	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/dn"
)

// The directory as the changes planned so far would leave it.
//
// A changeset is applied in order, so the second change in it meets the
// directory the first one left, not the directory as it is now. Planning every
// change against the live directory alone misjudged exactly the sets an
// operator builds on purpose: a subtree deleted deepest first read as a row of
// containers that "have children", and an entry added and then modified read
// as a modify of nothing -- refused, and quietly left out of what was applied,
// so the set applied did the opposite of the set reviewed.
//
// The overlay is what each change is classified against. It is never what a
// baseline binds: the apply path verifies every baseline against the directory
// before the first change runs, when the directory is still as it was when the
// plan was made, so a token binds that state. A modify of an entry the set
// adds is bound to "there is no such entry", and that is what the check finds.
//
// What the overlay cannot model it refuses rather than guesses. A rename moves
// everything below the entry along with it, and the entries below are not read
// one by one; a change that acts on an entry under one moved earlier in the
// set is refused as depending on that move.

// ProblemDependsOnEarlier: a change acts on an entry below one that an earlier
// change in the same set moves or renames, which the plan cannot see into.
const ProblemDependsOnEarlier ProblemCode = "depends_on_earlier"

// overlayEntry is the planned state of one DN that an earlier change touched.
type overlayEntry struct {
	// at is where the entry stands once the set so far has run.
	at dn.DN
	// gone: deleted, or moved away, by an earlier change.
	gone bool
	// created: the set creates the entry, so base is all of it. Otherwise it
	// is read from the directory at origin.
	created bool
	base    *directory.Entry
	origin  dn.DN
	// mods are applied in order on top of base, or of what origin holds.
	mods []directory.Mod
}

// inPlace reports whether the entry is one the directory holds at the same
// DN, so the directory's own counts below and above it already include it.
func (e *overlayEntry) inPlace() bool {
	return !e.gone && !e.created && e.origin.Equal(e.at)
}

// removal is an entry the directory holds that an earlier change takes away
// from under its parent: deleted, or moved elsewhere with what is below it.
type removal struct {
	at dn.DN
	// weight is how many directory entries go with it, itself included.
	weight int
}

type overlay struct {
	pl      *Planner
	r       Reader
	entries map[string]*overlayEntry
	removed []removal
	// moved are the old and new places of entries moved with children.
	moved []dn.DN
}

func newOverlay(pl *Planner, r Reader) *overlay {
	return &overlay{pl: pl, r: r, entries: map[string]*overlayEntry{}}
}

// touched reports whether an earlier change in the set decides what is at
// target, so the directory alone does not.
func (o *overlay) touched(target dn.DN) bool {
	_, ok := o.entries[target.Key()]
	return ok
}

// underMoved reports whether target is strictly below an entry an earlier
// change moved together with its children.
func (o *overlay) underMoved(target dn.DN) bool {
	for _, m := range o.moved {
		if len(target) > len(m) && target.HasSuffix(m) {
			return true
		}
	}
	return false
}

// read is the entry at target as the set so far would leave it, or nil.
func (o *overlay) read(ctx context.Context, target dn.DN, attrs []string) (*directory.Entry, error) {
	e, ok := o.entries[target.Key()]
	if !ok {
		return o.pl.read(ctx, o.r, target, attrs)
	}
	if e.gone {
		return nil, nil
	}
	var out *directory.Entry
	if e.created {
		out = cloneEntry(e.base)
	} else {
		// The modifications are replayed over what the directory holds, so
		// the attributes they touch are read as well as the ones asked for.
		want := append([]string(nil), attrs...)
		for _, m := range e.mods {
			want = append(want, m.Name)
		}
		live, err := o.pl.read(ctx, o.r, e.origin, want)
		if err != nil || live == nil {
			return nil, err
		}
		out = cloneEntry(live)
	}
	out.DN = target
	for _, m := range e.mods {
		setFolded(out, m.Name, applyMod(out.Get(m.Name), m))
	}
	return out, nil
}

// exists reports whether there is an entry at target as the set so far would
// leave it.
func (o *overlay) exists(ctx context.Context, target dn.DN) (bool, error) {
	e, err := o.read(ctx, target, []string{"objectClass"})
	return e != nil, err
}

// hasChildren reports whether target would have children: the directory's,
// less those an earlier change removes, plus those an earlier change creates.
func (o *overlay) hasChildren(ctx context.Context, target dn.DN) (bool, error) {
	for _, e := range o.entries {
		if !e.gone && e.at.IsChildOf(target) {
			return true, nil
		}
	}
	origin := target
	if e, ok := o.entries[target.Key()]; ok {
		if e.created {
			// Nothing in the directory is below an entry it does not hold.
			return false, nil
		}
		origin = e.origin
	}
	counter, ok := o.r.(ChildCounter)
	if !ok {
		return false, nil
	}
	kids, err := counter.HasChildren(ctx, origin)
	if err != nil || !kids {
		return false, err
	}
	gone := o.removedBelow(origin)
	if gone == 0 {
		return true, nil
	}
	below, ok := o.r.(SubtreeCounter)
	if !ok {
		return true, nil
	}
	count, _, err := below.CountBelow(ctx, origin, gone+1)
	if err != nil {
		return false, err
	}
	return count > gone, nil
}

// countBelow counts the entries strictly below target as the set so far would
// leave them, in the directory's terms for one it holds.
func (o *overlay) countBelow(ctx context.Context, target dn.DN, limit int) (int, bool, error) {
	created := 0
	for _, e := range o.entries {
		if e.gone || e.inPlace() {
			continue
		}
		if len(e.at) > len(target) && e.at.HasSuffix(target) {
			created++
		}
	}
	origin := target
	if e, ok := o.entries[target.Key()]; ok {
		if e.created {
			return created, false, nil
		}
		origin = e.origin
	}
	counter, ok := o.r.(SubtreeCounter)
	if !ok {
		return created, false, nil
	}
	gone := o.removedBelow(origin)
	count, truncated, err := counter.CountBelow(ctx, origin, limit+gone)
	if err != nil {
		return 0, false, err
	}
	count = count - gone + created
	if count < 0 {
		count = 0
	}
	return count, truncated, nil
}

// removedBelow is how many directory entries strictly below target earlier
// changes take away.
func (o *overlay) removedBelow(target dn.DN) int {
	n := 0
	for _, r := range o.removed {
		if len(r.at) > len(target) && r.at.HasSuffix(target) {
			n += r.weight
		}
	}
	return n
}

// record folds a change that will run into the overlay.
func (o *overlay) record(item Item) {
	key := item.DN.Key()
	prior, had := o.entries[key]
	if !had {
		prior = &overlayEntry{at: item.DN, origin: item.DN}
	}
	// Whether the directory holds this entry here, so taking it away changes
	// what its parent has below it.
	inDirectory := prior.inPlace()
	switch item.Action {
	case ActionAdd:
		o.entries[key] = &overlayEntry{at: item.DN, created: true, base: entryFromAdd(item.Record)}
	case ActionModify:
		prior.mods = append(prior.mods, item.Record.Mods...)
		o.entries[key] = prior
	case ActionDelete:
		if inDirectory {
			o.removed = append(o.removed, removal{at: item.DN, weight: 1})
		}
		o.entries[key] = &overlayEntry{at: item.DN, gone: true}
	case ActionRename:
		target, err := item.Record.Target()
		if err != nil {
			return
		}
		moved := &overlayEntry{at: target, created: prior.created, origin: prior.origin,
			mods: append([]directory.Mod(nil), prior.mods...)}
		if prior.created {
			moved.base = cloneEntry(prior.base)
			moved.base.DN = target
		}
		moved.mods = append(moved.mods, rdnMods(item.DN, target, item.Record.DeleteOldRDN)...)
		if inDirectory {
			weight := 1
			if item.Subordinates != nil {
				// When the count was truncated the parent may be judged to
				// still have children it will not have: a refusal, never a
				// delete the directory turns down.
				weight += item.Subordinates.Count
			}
			o.removed = append(o.removed, removal{at: item.DN, weight: weight})
		}
		if item.Subordinates != nil && item.Subordinates.Count > 0 {
			o.moved = append(o.moved, item.DN, target)
		}
		o.entries[key] = &overlayEntry{at: item.DN, gone: true}
		o.entries[target.Key()] = moved
	}
}

// rdnMods is what a rename does to the entry's attributes: the new RDN's values
// are added, and with deleteOldRDN the old RDN's values that are not also in
// the new one are removed.
func rdnMods(from, to dn.DN, deleteOld bool) []directory.Mod {
	var mods []directory.Mod
	newRDN := to.RDN()
	for _, ava := range newRDN {
		mods = append(mods, directory.Mod{Op: directory.ModAdd, Name: ava.Type, Values: [][]byte{[]byte(ava.Value)}})
	}
	if deleteOld {
		for _, ava := range from.RDN() {
			kept := false
			for _, n := range newRDN {
				if strings.EqualFold(n.Type, ava.Type) && strings.EqualFold(n.Value, ava.Value) {
					kept = true
				}
			}
			if !kept {
				mods = append(mods, directory.Mod{Op: directory.ModDelete, Name: ava.Type, Values: [][]byte{[]byte(ava.Value)}})
			}
		}
	}
	return mods
}

func entryFromAdd(rec directory.ChangeRecord) *directory.Entry {
	e := directory.NewEntry(rec.DN)
	for _, a := range rec.Attrs {
		setFolded(e, a.Name, append(e.Get(a.Name), a.Values...))
	}
	return e
}

func cloneEntry(src *directory.Entry) *directory.Entry {
	out := directory.NewEntry(src.DN)
	for _, name := range src.Order {
		out.Set(name, append([][]byte(nil), src.Attributes[name]...))
	}
	for name, values := range src.Attributes {
		if _, ok := out.Attributes[name]; !ok {
			out.Set(name, append([][]byte(nil), values...))
		}
	}
	return out
}

// setFolded sets an attribute under the name the entry already uses for it,
// matching case-insensitively, and drops it when no value
// is left.
func setFolded(e *directory.Entry, name string, values [][]byte) {
	key := name
	for existing := range e.Attributes {
		if strings.EqualFold(existing, name) {
			key = existing
			break
		}
	}
	if len(values) == 0 {
		delete(e.Attributes, key)
		for i, n := range e.Order {
			if n == key {
				e.Order = append(e.Order[:i], e.Order[i+1:]...)
				break
			}
		}
		return
	}
	e.Set(key, values)
}
