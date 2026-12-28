package plan

import (
	"sort"
	"strings"

	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/filter"
	"github.com/hazame-hub/alder/internal/schema"
)

// Making the baseline hold at the moment of the write, not only just before it.
//
// Apply checks every baseline against a fresh read and then writes. Those are
// two operations, and a change somebody else makes between them -- another
// administrator applying a plan made from the same state, typically -- was
// overwritten by a change planned against what it replaced, with no 409. The
// check was right when it ran and wrong when the write landed.
//
// A guard closes that window by handing the condition to the directory, which
// evaluates it in the same operation as the write. There are two ways to do
// it, and which one a write gets depends on what the server offers:
//
//   - The LDAP Assertion control (RFC 4528). The write carries a filter
//     naming the entry's change sequence number as it was when the baseline
//     was checked, read in the same read. Any change to the entry since moves
//     it, and the server refuses the write with assertionFailed. This covers a
//     modify, a delete and a rename alike.
//
//   - Without the control, a modify is sent self-checking: each replacement
//     of an attribute whose values the check just saw is preceded, in the same
//     modify, by a deletion of exactly those values. A modify is atomic, so if
//     somebody else has removed or changed any of them since, the deletion
//     fails with noSuchAttribute and nothing is written. When they are all
//     still there, deleting them and then replacing the attribute leaves the
//     entry exactly as the replacement alone would: the effect is the one the
//     reviewed LDIF describes, or nothing.
//
// What the second form cannot see is a value *added* since the check to a
// multi-valued attribute whose existing values were left alone, or one set on
// an attribute that was empty -- there is nothing to delete that would fail.
// Those writes still replace whatever is there, exactly as the reviewed LDIF
// says, and that remaining window is documented rather than hidden.

// ChangeVersionAttribute is the operational attribute a guard asserts on where
// the server offers the Assertion control: OpenLDAP's entryCSN, which moves on
// every change to the entry, at microsecond resolution. A server that does not
// return it for an entry gets the self-checking form instead.
const ChangeVersionAttribute = "entryCSN"

// selfCheckingValueLimit bounds how many current values a self-checking
// deletion names. Beyond it the replacement is sent as planned: deleting a
// hundred thousand members by value in order to replace them would double the
// size of the request for a guarantee a group that size cannot get from this
// form anyway, since its usual race is an addition.
const selfCheckingValueLimit = 256

// Guard is how one verified change is sent.
type Guard struct {
	// Assertion is the RFC 4528 filter to send with the write, or empty.
	Assertion string
	// Record is the operation as it goes on the wire. It is the planned
	// record, or -- when SelfChecking -- that record with the deletions of
	// the values it was verified against inserted before its replacements.
	Record directory.ChangeRecord
	// SelfChecking reports that Record differs from the planned record.
	SelfChecking bool
	// Precheck is a modify to send, alone, right before a delete on a server
	// without the Assertion control: it deletes each verified value it
	// names and adds it straight back, so it changes nothing, and it fails
	// with noSuchAttribute when any of them has been removed or changed
	// since the check. Nil when there is nothing it could name.
	Precheck *directory.ChangeRecord
}

// Guarded reports whether the write carries any condition at all.
func (g Guard) Guarded() bool { return g.Assertion != "" || g.SelfChecking || g.Precheck != nil }

// GuardFor works out how to send a change whose baseline has just been checked
// against live, the entry as that check read it. assertion says the server
// offers the Assertion control.
//
// An add has no guard: the directory refuses an add of an entry that exists,
// in the same operation, which is already the condition its baseline states.
// A password change has none either: it depends on the entry existing and on
// nothing that can be read back.
func GuardFor(record directory.ChangeRecord, live *directory.Entry, sch *schema.Schema, assertion bool) Guard {
	g := Guard{Record: record}
	if live == nil {
		return g
	}
	switch record.Type {
	case directory.ChangeModify, directory.ChangeDelete, directory.ChangeModRDN:
	default:
		return g
	}
	if assertion {
		if csn := live.Get(ChangeVersionAttribute); len(csn) == 1 && len(csn[0]) > 0 {
			if rendered, err := filter.Equal(ChangeVersionAttribute, string(csn[0])).Render(); err == nil {
				g.Assertion = rendered
				return g
			}
		}
	}
	switch record.Type {
	case directory.ChangeModify:
		if mods, changed := selfChecking(record, live, sch); changed {
			g.Record.Mods = mods
			g.SelfChecking = true
		}
	case directory.ChangeDelete:
		g.Precheck = deletePrecheck(record, live, sch)
	}
	return g
}

// deletePrecheck is the no-op modify sent right before a delete where there is
// no Assertion control: every verified value of every attribute it can name,
// deleted and added back in one atomic modify.
//
// A delete cannot be made self-checking the way a modify is -- it has no
// values to precede -- so without it, an edit landing between the check and
// the delete was deleted with the entry (the 2026-12-25 final review measured
// that 7 times in 10 on 389 DS). The modify moves the condition to the last
// round trip before the delete: an edit that removed or changed any value it
// names refuses it, and the delete is not sent. What it changes when it
// succeeds is nothing but the entry's modification time, and the entry is
// deleted the next moment.
//
// It names no attribute that is part of the entry's name (some servers refuse
// to delete a naming value even to put it back), and no DN-valued one: on 389
// DS a delete and re-add of member values makes the memberOf plugin rewrite
// every member entry, a write on entries nobody reviewed. It names at most
// selfCheckingValueLimit values in all, the fewest-valued attributes first.
func deletePrecheck(record directory.ChangeRecord, live *directory.Entry, sch *schema.Schema) *directory.ChangeRecord {
	if sch == nil {
		return nil
	}
	rdn := map[string]bool{}
	for _, atv := range record.DN.RDN() {
		rdn[foldAttribute(sch, atv.Type)] = true
	}
	type held struct {
		name   string
		values [][]byte
	}
	var candidates []held
	seen := map[string]bool{}
	names := make([]string, 0, len(live.Attributes))
	for name := range live.Attributes {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		values := live.Attributes[name]
		key := foldAttribute(sch, name)
		if seen[key] || rdn[key] || len(values) == 0 || !deletableByValue(sch, name) || dnValued(sch, name) {
			continue
		}
		seen[key] = true
		candidates = append(candidates, held{name: name, values: values})
	}
	sort.SliceStable(candidates, func(i, j int) bool { return len(candidates[i].values) < len(candidates[j].values) })
	var mods []directory.Mod
	total := 0
	for _, c := range candidates {
		if total+len(c.values) > selfCheckingValueLimit {
			break
		}
		total += len(c.values)
		mods = append(mods,
			directory.Mod{Op: directory.ModDelete, Name: c.name, Values: c.values},
			directory.Mod{Op: directory.ModAdd, Name: c.name, Values: c.values})
	}
	if len(mods) == 0 {
		return nil
	}
	return &directory.ChangeRecord{DN: record.DN, Type: directory.ChangeModify, Mods: mods}
}

// selfCheckingAddLimit bounds the values an add to an attribute that holds
// some is guarded with: each is deleted and added back in the same modify.
const selfCheckingAddLimit = 16

// dnValued reports an attribute whose values name other entries, by its
// equality rule: a write to it is what referential plugins act on.
func dnValued(sch *schema.Schema, name string) bool {
	at := sch.AttributeType(name)
	if at == nil {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(sch.EffectiveEquality(at))) {
	case "distinguishednamematch", "2.5.13.1", "uniquemembermatch", "2.5.13.23":
		return true
	}
	return false
}

// selfChecking returns a modify's modifications with a deletion of the
// verified values inserted before each replacement it can guard, and whether it
// inserted any.
//
// Only the first modification of an attribute is guarded: the values the check
// saw are the entry's before the modify, and after an earlier modification of
// the same attribute they are no longer what the deletion would meet.
func selfChecking(record directory.ChangeRecord, live *directory.Entry, sch *schema.Schema) ([]directory.Mod, bool) {
	if sch == nil {
		// Without a schema there is no telling whether a value can be deleted
		// by value at all, and a guard the directory refuses for that reason
		// would turn a working change into a failing one.
		return record.Mods, false
	}
	rdn := map[string]bool{}
	for _, atv := range record.DN.RDN() {
		rdn[foldAttribute(sch, atv.Type)] = true
	}
	touched := map[string]bool{}
	out := make([]directory.Mod, 0, len(record.Mods)+1)
	changed := false
	for _, m := range record.Mods {
		key := foldAttribute(sch, m.Name)
		first := !touched[key]
		touched[key] = true
		guardable := first && !rdn[key] && deletableByValue(sch, m.Name)
		var held [][]byte
		if guardable {
			held = heldValues(live, sch, m.Name)
		}
		switch {
		case !guardable || len(held) == 0 || len(held) > selfCheckingValueLimit:
			out = append(out, m)
		case m.Op == directory.ModReplace:
			out = append(out, directory.Mod{Op: directory.ModDelete, Name: m.Name, Values: held}, m)
			changed = true
		case m.Op == directory.ModDelete && len(m.Values) == 0:
			// Removing the whole attribute. Deleting the values seen and then
			// replacing the attribute with nothing removes it just the same;
			// a valueless delete after them would fail on the attribute it had
			// just emptied.
			out = append(out,
				directory.Mod{Op: directory.ModDelete, Name: m.Name, Values: held},
				directory.Mod{Op: directory.ModReplace, Name: m.Name})
			changed = true
		case m.Op == directory.ModAdd && len(held) <= selfCheckingAddLimit && !dnValued(sch, m.Name):
			// Adding to an attribute that holds values. The add alone fails
			// only when the new value is already there; the values the check
			// saw could have been removed or changed since and it would not
			// notice. Deleting exactly those and adding them back with the
			// new ones fails if any is gone, and otherwise leaves the
			// attribute as the add alone would. Not for DN-valued attributes,
			// whose delete and re-add 389 DS's memberOf plugin turns into a
			// write on every member entry, and not past a few values.
			out = append(out,
				directory.Mod{Op: directory.ModDelete, Name: m.Name, Values: held},
				directory.Mod{Op: directory.ModAdd, Name: m.Name, Values: append(append([][]byte{}, held...), m.Values...)})
			changed = true
		default:
			// A delete of named values already fails when a value is no
			// longer there; a larger add, or one to a DN-valued attribute,
			// goes as planned.
			out = append(out, m)
		}
	}
	return out, changed
}

// deletableByValue reports whether a value of the attribute can be named in a
// deletion with confidence that the directory matches it: a user attribute
// the schema defines, with no options, not a secret, whose equality rule is one
// both servers implement for every value they would hand back.
func deletableByValue(sch *schema.Schema, name string) bool {
	if strings.Contains(name, ";") || schema.IsSensitive(name) {
		return false
	}
	at := sch.AttributeType(name)
	if at == nil || at.NoUserModification || strings.EqualFold(schema.BaseName(name), "objectClass") {
		return false
	}
	return guardRules[strings.ToLower(strings.TrimSpace(sch.EffectiveEquality(at)))]
}

// guardRules are the equality rules a self-checking deletion is sent under,
// by name and by OID, folded. Each compares a value the server returned with
// the value it holds, which is all the deletion needs.
var guardRules = map[string]bool{
	"caseignorematch": true, "2.5.13.2": true,
	"caseexactmatch": true, "2.5.13.5": true,
	"caseignoreia5match": true, "1.3.6.1.4.1.1466.109.114.2": true,
	"caseexactia5match": true, "1.3.6.1.4.1.1466.109.114.1": true,
	"caseignorelistmatch": true, "2.5.13.11": true,
	"distinguishednamematch": true, "2.5.13.1": true,
	"uniquemembermatch": true, "2.5.13.23": true,
	"integermatch": true, "2.5.13.14": true,
	"numericstringmatch": true, "2.5.13.8": true,
	"telephonenumbermatch": true, "2.5.13.20": true,
	"octetstringmatch": true, "2.5.13.17": true,
	"generalizedtimematch": true, "2.5.13.27": true,
	"booleanmatch": true, "2.5.13.13": true,
	"objectidentifiermatch": true, "2.5.13.0": true,
}

// heldValues is what live holds for an attribute under any of its names: a
// change may name an attribute by an alias the server returns under another.
func heldValues(live *directory.Entry, sch *schema.Schema, name string) [][]byte {
	if v := live.Get(name); len(v) > 0 {
		return v
	}
	if at := sch.AttributeType(name); at != nil {
		for _, n := range at.Names {
			if v := live.Get(n); len(v) > 0 {
				return v
			}
		}
		if at.OID != "" {
			return live.Get(at.OID)
		}
	}
	return nil
}

// foldAttribute names an attribute the same way whichever of its names or its
// OID a change uses.
func foldAttribute(sch *schema.Schema, name string) string {
	if at := sch.AttributeType(schema.BaseName(name)); at != nil && at.OID != "" {
		return at.OID
	}
	return strings.ToLower(schema.BaseName(name))
}
