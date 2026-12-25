package plan

import (
	"testing"

	"github.com/hazame-hub/alder/internal/directory"
)

// A set is applied in order, so each change is planned against what the ones
// before it leave behind.

const deltest = "ou=deltest,dc=alder,dc=test"

func deleteRecord(t *testing.T, d string) directory.ChangeRecord {
	t.Helper()
	return directory.ChangeRecord{DN: mustParse(t, d), Type: directory.ChangeDelete}
}

func subtreeDirectory(t *testing.T) *countingDirectory {
	t.Helper()
	d := &countingDirectory{}
	d.put(t, deltest, []string{"objectClass", "organizationalUnit"}, []string{"ou", "deltest"})
	d.put(t, "ou=a,"+deltest, []string{"objectClass", "organizationalUnit"}, []string{"ou", "a"})
	d.put(t, "ou=b,ou=a,"+deltest, []string{"objectClass", "organizationalUnit"}, []string{"ou", "b"})
	d.put(t, "cn=leaf,ou=b,ou=a,"+deltest, []string{"objectClass", "person"}, []string{"cn", "leaf"})
	d.put(t, "cn=leaf2,"+deltest, []string{"objectClass", "person"}, []string{"cn", "leaf2"})
	return d
}

func wantActions(t *testing.T, p Plan, want ...Action) {
	t.Helper()
	if len(p.Items) != len(want) {
		t.Fatalf("%d items, want %d", len(p.Items), len(want))
	}
	for i, w := range want {
		if got := p.Items[i]; got.Action != w {
			t.Errorf("item %d (%s): %s %+v %q, want %s", i, got.DN, got.Action, got.Problem, got.Reason, w)
		}
	}
}

// "Delete with contents" stages a subtree deepest first. Every container's
// children are gone by the time it is deleted, so the whole set plans as
// deletions and applies in one review -- not the leaves now and a container
// per level later.
func TestASubtreeDeletedDeepestFirstPlansWhole(t *testing.T) {
	d := subtreeDirectory(t)
	records := []directory.ChangeRecord{
		deleteRecord(t, "cn=leaf,ou=b,ou=a,"+deltest),
		deleteRecord(t, "cn=leaf2,"+deltest),
		deleteRecord(t, "ou=b,ou=a,"+deltest),
		deleteRecord(t, "ou=a,"+deltest),
		deleteRecord(t, deltest),
	}
	p, err := newTestPlanner(t).Compute(t.Context(), d, testSchema(t), records, Options{})
	if err != nil {
		t.Fatal(err)
	}
	wantActions(t, p, ActionDelete, ActionDelete, ActionDelete, ActionDelete, ActionDelete)
	if len(p.Subtrees) != 1 || p.Subtrees[0].Entries != 5 {
		t.Errorf("subtrees = %+v, want one of 5", p.Subtrees)
	}
}

// Order is the operator's and is never inferred: a container deleted before
// its children still has them when it runs.
func TestAContainerDeletedBeforeItsChildrenIsStillRefused(t *testing.T) {
	d := subtreeDirectory(t)
	records := []directory.ChangeRecord{
		deleteRecord(t, "ou=b,ou=a,"+deltest),
		deleteRecord(t, "cn=leaf,ou=b,ou=a,"+deltest),
	}
	p, err := newTestPlanner(t).Compute(t.Context(), d, testSchema(t), records, Options{})
	if err != nil {
		t.Fatal(err)
	}
	wantActions(t, p, ActionConflict, ActionDelete)
	if p.Items[0].Problem.Code != ProblemHasChildren {
		t.Errorf("problem = %s, want has_children", p.Items[0].Problem.Code)
	}
}

// Deleting some of the children is not deleting all of them.
func TestAContainerWithAChildTheSetKeepsIsRefused(t *testing.T) {
	d := subtreeDirectory(t)
	records := []directory.ChangeRecord{
		deleteRecord(t, "cn=leaf2,"+deltest),
		deleteRecord(t, deltest),
	}
	p, err := newTestPlanner(t).Compute(t.Context(), d, testSchema(t), records, Options{})
	if err != nil {
		t.Fatal(err)
	}
	wantActions(t, p, ActionDelete, ActionConflict)
}

// A child moved out from under a container counts as gone from it.
func TestAChildMovedAwayLeavesItsParentDeletable(t *testing.T) {
	d := &countingDirectory{}
	d.put(t, deltest, []string{"objectClass", "organizationalUnit"}, []string{"ou", "deltest"})
	d.put(t, "cn=leaf,"+deltest, []string{"objectClass", "person"}, []string{"cn", "leaf"})
	records := []directory.ChangeRecord{
		moveRecord(t, "cn=leaf,"+deltest, "cn=leaf", people),
		deleteRecord(t, deltest),
	}
	p, err := newTestPlanner(t).Compute(t.Context(), d, testSchema(t), records, Options{})
	if err != nil {
		t.Fatal(err)
	}
	wantActions(t, p, ActionRename, ActionDelete)
}

// A set that creates an entry and then works on it is planned against the
// entry it creates. Planned against the live directory alone the later steps
// read as conflicts and no-ops, and the set that ran created exactly the
// entries it ended by deleting.
func TestASetThatActsOnWhatItCreatesPlansEveryStep(t *testing.T) {
	d := &countingDirectory{}
	newp := "ou=newp,dc=alder,dc=test"
	kid := "cn=kid," + newp
	kid2 := "cn=kid2," + newp
	records := []directory.ChangeRecord{
		addRecord(t, newp, []string{"objectClass", "organizationalUnit"}, []string{"ou", "newp"}),
		addRecord(t, kid, []string{"objectClass", "person"}, []string{"cn", "kid"}, []string{"sn", "K"}),
		modifyRecord(t, kid, directory.ModAdd, "description", "first"),
		moveRecord(t, kid, "cn=kid2", ""),
		modifyRecord(t, kid2, directory.ModReplace, "description", "second"),
		deleteRecord(t, kid2),
		deleteRecord(t, newp),
	}
	pl := newTestPlanner(t)
	p, err := pl.Compute(t.Context(), d, testSchema(t), records, Options{})
	if err != nil {
		t.Fatal(err)
	}
	wantActions(t, p, ActionAdd, ActionAdd, ActionModify, ActionRename, ActionModify, ActionDelete, ActionDelete)

	// Every baseline binds the directory as it is before the set runs, which
	// is when the apply path checks them all.
	for i, item := range p.Items {
		if err := pl.Verify(t.Context(), d, item.Record, item.Baseline); err != nil {
			t.Errorf("item %d (%s %s): %v", i, item.Action, item.DN, err)
		}
	}
}

// A modify that the earlier one already made is a no-op, and a modify that
// an earlier one makes possible is not refused.
func TestAModifyIsJudgedAgainstEarlierModifies(t *testing.T) {
	d := &countingDirectory{}
	d.put(t, alice, []string{"objectClass", "person"}, []string{"cn", "Alice"}, []string{"sn", "L"})
	records := []directory.ChangeRecord{
		modifyRecord(t, alice, directory.ModAdd, "description", "one"),
		modifyRecord(t, alice, directory.ModAdd, "description", "one"),
		modifyRecord(t, alice, directory.ModDelete, "description", "one"),
	}
	p, err := newTestPlanner(t).Compute(t.Context(), d, testSchema(t), records, Options{})
	if err != nil {
		t.Fatal(err)
	}
	wantActions(t, p, ActionModify, ActionUnchanged, ActionModify)
}

// A delete followed by an add of the same name is a replacement, not an add
// of an entry that exists.
func TestADeleteThenAddOfTheSameNameIsPlanned(t *testing.T) {
	d := &countingDirectory{}
	d.put(t, alice, []string{"objectClass", "person"}, []string{"cn", "Alice"}, []string{"sn", "L"})
	records := []directory.ChangeRecord{
		deleteRecord(t, alice),
		addRecord(t, alice, []string{"objectClass", "person"}, []string{"cn", "Alice"}, []string{"sn", "M"}),
	}
	p, err := newTestPlanner(t).Compute(t.Context(), d, testSchema(t), records, Options{})
	if err != nil {
		t.Fatal(err)
	}
	wantActions(t, p, ActionDelete, ActionAdd)
}

func TestAnAddUnderAMissingParentIsAConflict(t *testing.T) {
	d := &countingDirectory{}
	d.bare = true
	d.put(t, "dc=alder,dc=test", []string{"objectClass", "domain"})
	orphan := "cn=x,ou=nonexistent,dc=alder,dc=test"
	t.Run("missing", func(t *testing.T) {
		p, err := newTestPlanner(t).Compute(t.Context(), d, testSchema(t), []directory.ChangeRecord{
			addRecord(t, orphan, []string{"objectClass", "person"}, []string{"cn", "x"}, []string{"sn", "x"}),
		}, Options{})
		if err != nil {
			t.Fatal(err)
		}
		item := only(t, p)
		if item.Action != ActionConflict || item.Problem.Code != ProblemParentMissing {
			t.Fatalf("got %s %+v, want a parent_missing conflict", item.Action, item.Problem)
		}
	})
	t.Run("added earlier in the set", func(t *testing.T) {
		p, err := newTestPlanner(t).Compute(t.Context(), d, testSchema(t), []directory.ChangeRecord{
			addRecord(t, "ou=nonexistent,dc=alder,dc=test", []string{"objectClass", "organizationalUnit"},
				[]string{"ou", "nonexistent"}),
			addRecord(t, orphan, []string{"objectClass", "person"}, []string{"cn", "x"}, []string{"sn", "x"}),
		}, Options{})
		if err != nil {
			t.Fatal(err)
		}
		wantActions(t, p, ActionAdd, ActionAdd)
	})
	t.Run("deleted earlier in the set", func(t *testing.T) {
		d := &countingDirectory{}
		d.put(t, deltest, []string{"objectClass", "organizationalUnit"}, []string{"ou", "deltest"})
		p, err := newTestPlanner(t).Compute(t.Context(), d, testSchema(t), []directory.ChangeRecord{
			deleteRecord(t, deltest),
			addRecord(t, "cn=x,"+deltest, []string{"objectClass", "person"}, []string{"cn", "x"}, []string{"sn", "x"}),
		}, Options{})
		if err != nil {
			t.Fatal(err)
		}
		wantActions(t, p, ActionDelete, ActionConflict)
	})
	t.Run("a naming context", func(t *testing.T) {
		d := &countingDirectory{}
		d.bare = true
		suffix := mustParse(t, "dc=other,dc=test")
		p, err := newTestPlanner(t).Compute(t.Context(), d, nil, []directory.ChangeRecord{
			addRecord(t, suffix.String(), []string{"objectClass", "domain"}, []string{"dc", "other"}),
		}, Options{NamingContexts: []dnT{suffix}})
		if err != nil {
			t.Fatal(err)
		}
		wantActions(t, p, ActionAdd)
	})
}

// What is below an entry moved with its children is not read one by one, so
// a change there is refused as depending on the move rather than guessed at.
func TestAChangeBelowAnEntryMovedEarlierIsRefused(t *testing.T) {
	d := subtreeDirectory(t)
	records := []directory.ChangeRecord{
		moveRecord(t, "ou=a,"+deltest, "ou=a2", ""),
		modifyRecord(t, "ou=b,ou=a2,"+deltest, directory.ModAdd, "description", "moved"),
		modifyRecord(t, "ou=b,ou=a,"+deltest, directory.ModAdd, "description", "old place"),
	}
	p, err := newTestPlanner(t).Compute(t.Context(), d, testSchema(t), records, Options{})
	if err != nil {
		t.Fatal(err)
	}
	wantActions(t, p, ActionRename, ActionConflict, ActionConflict)
	for _, item := range p.Items[1:] {
		if item.Problem.Code != ProblemDependsOnEarlier {
			t.Errorf("%s: problem = %s, want depends_on_earlier", item.DN, item.Problem.Code)
		}
	}
	if p.Items[0].Subordinates == nil || p.Items[0].Subordinates.Count != 2 {
		t.Errorf("subordinates = %+v, want 2", p.Items[0].Subordinates)
	}
}
