package plan

import (
	"strings"

	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/dn"
	"github.com/hazame-hub/alder/internal/schema"
)

// Schema changes that depend on one another.
//
// A schema definition refers to others: an object class to its superclasses
// and to the attribute types it requires or allows, an attribute type to its
// supertype. A plan reads each change against the directory as it is, so it
// can see what the live schema defines -- and, going through the set in order,
// what the changes before this one would add or remove. That is enough to catch
// the two mistakes a set of schema changes makes most: adding a definition
// before what it names exists, and removing a definition something else still
// names. Both are conflicts with a stable code; neither is fixed by adding or
// reordering changes on anyone's behalf.
//
// It does not model everything a server checks, and does not try: a definition
// the planner cannot parse is left for the directory to judge.

// Problem codes for schema dependencies.
const (
	// ProblemDependencyRequired: a definition names another that neither the
	// live schema nor an earlier change in the set provides.
	ProblemDependencyRequired ProblemCode = "dependency_required"
	// ProblemReferencedBySchema: a definition is removed while the live schema,
	// less what the set removes, still names it.
	ProblemReferencedBySchema ProblemCode = "referenced_by_schema"
	// ProblemDefinitionExists: a definition is added whose OID, or one of
	// whose names, the schema already defines and the set does not remove
	// first (BUG-10 of the 2026-12-24 review: redefining 2.5.4.3, reusing
	// the name cn, or the OID of person was planned as an ordinary modify).
	ProblemDefinitionExists ProblemCode = "definition_exists"
)

// SchemaLocator reports whether an attribute of an entry holds schema
// definitions, and of which kind.
type SchemaLocator func(target dn.DN, attribute string) (directory.SchemaDefKind, bool)

type schemaDef struct {
	kind   directory.SchemaDefKind
	oid    string
	names  []string
	refsAT []string
	refsOC []string
}

func parseSchemaValue(kind directory.SchemaDefKind, raw []byte) (schemaDef, bool) {
	text := strings.TrimSpace(string(raw))
	// A configuration collection stores each definition behind its load order.
	if strings.HasPrefix(text, "{") {
		if end := strings.IndexByte(text, '}'); end > 0 {
			text = strings.TrimSpace(text[end+1:])
		}
	}
	switch kind {
	case directory.SchemaDefAttributeType:
		at, err := schema.ParseAttributeType(text)
		if err != nil {
			return schemaDef{}, false
		}
		d := schemaDef{kind: kind, oid: at.OID, names: at.Names}
		if at.SuperName != "" {
			d.refsAT = []string{at.SuperName}
		}
		return d, true
	case directory.SchemaDefObjectClass:
		oc, err := schema.ParseObjectClass(text)
		if err != nil {
			return schemaDef{}, false
		}
		return schemaDef{kind: kind, oid: oc.OID, names: oc.Names, refsOC: oc.SuperNames,
			refsAT: append(append([]string{}, oc.Must...), oc.May...)}, true
	}
	return schemaDef{}, false
}

// schemaState is the schema as the changes so far would leave it.
type schemaState struct {
	sch     *schema.Schema
	added   map[directory.SchemaDefKind]map[string]string // folded OID or name -> folded OID
	removed map[directory.SchemaDefKind]map[string]bool   // folded OID
}

func (s *schemaState) oidOf(kind directory.SchemaDefKind, ref string) (string, bool) {
	key := strings.ToLower(strings.TrimSpace(ref))
	if oid, ok := s.added[kind][key]; ok {
		return oid, true
	}
	if s.sch == nil {
		return "", false
	}
	switch kind {
	case directory.SchemaDefAttributeType:
		if at := s.sch.AttributeType(ref); at != nil {
			return strings.ToLower(at.OID), true
		}
	case directory.SchemaDefObjectClass:
		if oc := s.sch.ObjectClass(ref); oc != nil {
			return strings.ToLower(oc.OID), true
		}
	}
	return "", false
}

// provides reports whether a reference names a definition that exists once
// the changes so far are applied.
func (s *schemaState) provides(kind directory.SchemaDefKind, ref string) bool {
	oid, ok := s.oidOf(kind, ref)
	if !ok {
		return false
	}
	if _, readded := s.added[kind][oid]; readded {
		return true
	}
	return !s.removed[kind][oid]
}

// CheckSchemaDependencies turns applicable schema changes whose dependencies do
// not hold into conflicts, in the order the set would apply.
func CheckSchemaDependencies(p *Plan, sch *schema.Schema, locate SchemaLocator) {
	deps := newSchemaDeps(sch, locate)
	for i := range p.Items {
		deps.check(p, i)
	}
}

// schemaDeps is the dependency check as a walk: one item at a time, in order,
// carrying what the changes so far would have added and removed. The plan runs
// it beside classification rather than after it, so a change is judged against
// the schema the set will really leave -- a removal refused here removes
// nothing, and the changes that follow still see the definition.
type schemaDeps struct {
	sch    *schema.Schema
	locate SchemaLocator
	state  *schemaState
}

func newSchemaDeps(sch *schema.Schema, locate SchemaLocator) *schemaDeps {
	return &schemaDeps{sch: sch, locate: locate, state: &schemaState{sch: sch,
		added:   map[directory.SchemaDefKind]map[string]string{directory.SchemaDefAttributeType: {}, directory.SchemaDefObjectClass: {}},
		removed: map[directory.SchemaDefKind]map[string]bool{directory.SchemaDefAttributeType: {}, directory.SchemaDefObjectClass: {}},
	}}
}

// check judges one item, refusing it in place if its dependencies do not hold.
func (s *schemaDeps) check(p *Plan, i int) {
	if s == nil || s.locate == nil {
		return
	}
	sch, locate, state := s.sch, s.locate, s.state
	item := &p.Items[i]
	if item.Action.AppliesNothing() || item.Record.Type != directory.ChangeModify {
		return
	}
	var adds, deletes []schemaDef
	for _, m := range item.Record.Mods {
		kind, ok := locate(item.Record.DN, m.Name)
		if !ok {
			continue
		}
		for _, v := range m.Values {
			d, parsed := parseSchemaValue(kind, v)
			if !parsed {
				continue
			}
			switch m.Op {
			case directory.ModAdd:
				adds = append(adds, d)
			case directory.ModDelete:
				deletes = append(deletes, d)
			}
		}
	}
	if len(adds) == 0 && len(deletes) == 0 {
		return
	}
	readded := map[string]bool{}
	for _, d := range adds {
		readded[string(d.kind)+":"+strings.ToLower(d.oid)] = true
	}

	// What this change adds is available to itself: an object class and the
	// attribute type it needs may arrive together.
	local := &schemaState{sch: sch, added: map[directory.SchemaDefKind]map[string]string{}, removed: state.removed}
	for k, m := range state.added {
		local.added[k] = map[string]string{}
		for name, oid := range m {
			local.added[k][name] = oid
		}
	}
	for _, d := range adds {
		register(local.added[d.kind], d)
	}
	code, attribute := ProblemCode(""), ""
	for _, d := range adds {
		for _, ref := range d.refsAT {
			if !local.provides(directory.SchemaDefAttributeType, ref) {
				code, attribute = ProblemDependencyRequired, ref
			}
		}
		for _, ref := range d.refsOC {
			if !local.provides(directory.SchemaDefObjectClass, ref) {
				code, attribute = ProblemDependencyRequired, ref
			}
		}
		if code != "" {
			break
		}
	}
	if code == "" {
		for _, d := range adds {
			if readded[string(d.kind)+":"+strings.ToLower(d.oid)] && removedHere(deletes, d) {
				continue
			}
			if what := state.defined(d, deletes, inPlace(sch, item.Record.DN)); what != "" {
				code, attribute = ProblemDefinitionExists, what
				break
			}
		}
	}
	if code == "" {
		for _, d := range deletes {
			if readded[string(d.kind)+":"+strings.ToLower(d.oid)] {
				continue
			}
			if name := referrer(sch, state, d, deletes); name != "" {
				code, attribute = ProblemReferencedBySchema, name
				break
			}
		}
	}
	if code != "" {
		reason := "This schema change names " + attribute + ", which the schema would not define when it runs."
		switch code {
		case ProblemReferencedBySchema:
			reason = "This schema change removes a definition that " + attribute + " still names."
		case ProblemDefinitionExists:
			reason = "This schema change adds a definition that collides with " + attribute +
				", which the schema already defines. Replace that definition, or choose another OID and name."
		}
		action := item.Action
		*item = refuse(*item, ActionConflict, code, attribute, reason)
		item.Baseline = ""
		switch action {
		case ActionModify:
			p.Counts.Modify--
		case ActionAdd:
			p.Counts.Add--
		}
		p.Counts.Conflict++
		return
	}
	for _, d := range deletes {
		if !readded[string(d.kind)+":"+strings.ToLower(d.oid)] {
			state.removed[d.kind][strings.ToLower(d.oid)] = true
		}
	}
	for _, d := range adds {
		register(state.added[d.kind], d)
		delete(state.removed[d.kind], strings.ToLower(d.oid))
	}
}

func register(m map[string]string, d schemaDef) {
	oid := strings.ToLower(d.oid)
	m[oid] = oid
	for _, n := range d.names {
		m[strings.ToLower(n)] = oid
	}
}

// referrer names a live definition, not itself removed, that still refers to
// d, or "".
func referrer(sch *schema.Schema, state *schemaState, d schemaDef, deletes []schemaDef) string {
	if sch == nil {
		return ""
	}
	goingAway := func(kind directory.SchemaDefKind, oid string) bool {
		key := strings.ToLower(oid)
		if state.removed[kind][key] {
			return true
		}
		for _, other := range deletes {
			if other.kind == kind && strings.EqualFold(other.oid, oid) {
				return true
			}
		}
		return false
	}
	switch d.kind {
	case directory.SchemaDefAttributeType:
		must, may := sch.UsedBy(d.oid)
		for _, oc := range append(must, may...) {
			if !goingAway(directory.SchemaDefObjectClass, oc.OID) {
				return oc.Name()
			}
		}
		for _, at := range sch.AttributeTypes {
			if at.SuperName == "" || goingAway(directory.SchemaDefAttributeType, at.OID) {
				continue
			}
			if sup := sch.AttributeType(at.SuperName); sup != nil && strings.EqualFold(sup.OID, d.oid) {
				return at.Name()
			}
		}
	case directory.SchemaDefObjectClass:
		if oc := sch.ObjectClass(d.oid); oc != nil {
			for _, sub := range sch.SubclassesOf(oc) {
				if !goingAway(directory.SchemaDefObjectClass, sub.OID) {
					return sub.Name()
				}
			}
		}
	}
	return ""
}

// removedHere reports that the same change deletes a definition with d's OID,
// which is how a definition is replaced.
func removedHere(deletes []schemaDef, d schemaDef) bool {
	for _, x := range deletes {
		if x.kind == d.kind && strings.EqualFold(x.oid, d.oid) {
			return true
		}
	}
	return false
}

// defined names what an added definition collides with: a definition of
// either kind with its OID (an OID names one thing in the whole schema), or
// one of the same kind with one of its names under another OID -- in the live
// schema, less what the set removes, or added earlier in the set. "" when
// nothing does.
//
// replacesInPlace says the change is written to the subschema subentry
// itself, where an add of a definition with an existing OID and the same
// names replaces it (directory.BuildSchemaChange sends a replacement that
// way there); such an add is not a collision.
func (s *schemaState) defined(d schemaDef, deletes []schemaDef, replacesInPlace bool) string {
	gone := func(kind directory.SchemaDefKind, oid string) bool {
		key := strings.ToLower(oid)
		if s.removed[kind][key] {
			return true
		}
		for _, x := range deletes {
			if x.kind == kind && strings.EqualFold(x.oid, oid) {
				return true
			}
		}
		return false
	}
	oid := strings.ToLower(d.oid)
	for _, kind := range []directory.SchemaDefKind{directory.SchemaDefAttributeType, directory.SchemaDefObjectClass} {
		if _, ok := s.added[kind][oid]; ok {
			return d.oid
		}
	}
	if s.sch != nil {
		// An add that replaces the definition in place: same kind, OID and names.
		replaces := func(kind directory.SchemaDefKind, names []string) bool {
			return replacesInPlace && d.kind == kind && sameNameSet(names, d.names)
		}
		if at := s.sch.AttributeType(d.oid); at != nil && strings.EqualFold(at.OID, d.oid) &&
			!gone(directory.SchemaDefAttributeType, at.OID) && !replaces(directory.SchemaDefAttributeType, at.Names) {
			return d.oid + " (" + at.Name() + ")"
		}
		if oc := s.sch.ObjectClass(d.oid); oc != nil && strings.EqualFold(oc.OID, d.oid) &&
			!gone(directory.SchemaDefObjectClass, oc.OID) && !replaces(directory.SchemaDefObjectClass, oc.Names) {
			return d.oid + " (" + oc.Name() + ")"
		}
	}
	for _, n := range d.names {
		if other, ok := s.added[d.kind][strings.ToLower(n)]; ok && other != oid {
			return n
		}
		if s.sch == nil {
			continue
		}
		switch d.kind {
		case directory.SchemaDefAttributeType:
			if at := s.sch.AttributeType(n); at != nil && !strings.EqualFold(at.OID, d.oid) &&
				!gone(directory.SchemaDefAttributeType, at.OID) {
				return n
			}
		case directory.SchemaDefObjectClass:
			if oc := s.sch.ObjectClass(n); oc != nil && !strings.EqualFold(oc.OID, d.oid) &&
				!gone(directory.SchemaDefObjectClass, oc.OID) {
				return n
			}
		}
	}
	return ""
}

// inPlace reports that a schema change targets the subschema subentry the
// schema was read from.
func inPlace(sch *schema.Schema, target dn.DN) bool {
	if sch == nil || sch.DN == "" {
		return false
	}
	d, err := dn.Parse(sch.DN)
	return err == nil && d.Key() == target.Key()
}

// sameNameSet compares two lists of names without regard to case or order.
func sameNameSet(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	seen := map[string]int{}
	for _, n := range a {
		seen[strings.ToLower(n)]++
	}
	for _, n := range b {
		k := strings.ToLower(n)
		if seen[k] == 0 {
			return false
		}
		seen[k]--
	}
	return true
}
