package cli

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"reflect"
	"sort"
	"strings"
	"time"

	"github.com/spf13/pflag"

	"github.com/hazame-hub/alder/internal/apiclient"
	"github.com/hazame-hub/alder/internal/dn"
	"github.com/hazame-hub/alder/internal/project"
	"github.com/hazame-hub/alder/internal/schema"
	"github.com/hazame-hub/alder/internal/signing"
)

// A saved plan is the plan alder project plan or alder plan showed, kept in a
// file so that a later run can apply exactly that plan or refuse
// (docs/proposals/saved-plans.md).
//
// It carries no baseline. A baseline is a MAC under a key that exists only in
// the Alder process that issued it, so a file of them would stop applying at
// the first restart, and Alder keeps no key that outlives a process. What it
// carries instead is what a recovery bundle carries: exact operations, each
// with the state it expects to find, which any Alder can check. Applying it
// plans those operations as they are written and refuses if any no longer
// holds; what is applied then is applied with the baselines of that plan.

const (
	savedPlanFormat  = "alder-plan"
	savedPlanVersion = 1
)

type savedPlan struct {
	Format    string    `json:"format"`
	Version   int       `json:"version"`
	CreatedAt time.Time `json:"createdAt"`
	// AlderVersion is the client that made it. Informational: the format
	// version is what a reader checks.
	AlderVersion string `json:"alderVersion"`
	// Project is set on a plan alder project plan saved, and Input on one
	// alder plan saved: exactly one of them. Each is applied only by its own
	// command, which is how a project's plan is never applied without the
	// project's checks.
	Project     *savedPlanProject         `json:"project,omitempty"`
	Input       *savedPlanInput           `json:"input,omitempty"`
	Environment savedPlanEnvironment      `json:"environment"`
	Changes     []apiclient.ChangeRequest `json:"changes"`
	// Unchanged is how many entries the plan found as the project describes
	// them, for the summary. Nothing is checked against it.
	Unchanged int `json:"unchanged"`
}

type savedPlanProject struct {
	// Digest is the SHA-256 of the project's entries as its files describe
	// them, before any environment's suffix is applied. An apply refuses a
	// project that no longer renders to it.
	Digest string `json:"digest"`
}

// savedPlanInput is what alder plan was given. Informational: the changes are
// what is applied, and an apply needs nothing but the file.
type savedPlanInput struct {
	// Kind is ldif or changes.
	Kind string `json:"kind"`
	// Mode is how an LDIF document was read: changes or desired.
	Mode string `json:"mode,omitempty"`
	// Digest is the SHA-256 of the input as it was read, so a reviewer can
	// tell which file the plan came from.
	Digest string `json:"digest"`
}

type savedPlanEnvironment struct {
	// Name is the project's environment. A plan alder plan saved has none:
	// its directory is the host and bind below.
	Name   string `json:"name,omitempty"`
	Host   string `json:"host"`
	BindDN string `json:"bindDn"`
	// ConfigBindDN is the identity the configuration tree (cn=config, the
	// schema) was read and would be written as, absent when the plan was
	// made with none. An apply under another one, or with one where there
	// was none, or with none where there was one, is refused: the plan's
	// configuration changes were reviewed as that identity's.
	ConfigBindDN string           `json:"configBindDn,omitempty"`
	Rebase       *savedPlanRebase `json:"rebase,omitempty"`
}

type savedPlanRebase struct {
	From string `json:"from"`
	To   string `json:"to"`
}

// projectDigest is what a saved plan binds the project by: its entries, as
// the files describe them.
func projectDigest(p *project.Project) (string, error) {
	document, err := projectDocument(p)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256([]byte(document))
	return "sha256:" + hex.EncodeToString(sum[:]), nil
}

// environmentOf is what a saved plan records about where it was made, and
// what an apply compares.
func environmentOf(p *project.Project, envName string, conn *connection) savedPlanEnvironment {
	e := savedPlanEnvironment{Name: envName, Host: conn.label(), BindDN: conn.bindDN, ConfigBindDN: conn.configBindDN}
	if from, to, ok := p.Rebasing(envName); ok {
		e.Rebase = &savedPlanRebase{From: from.String(), To: to.String()}
	}
	return e
}

// savePlan turns the plan of a project into a saved plan and writes it. The
// caller has checked that every change in the plan can be applied as written.
func savePlan(ctx context.Context, env *Env, r *remote, p *project.Project, envName string, conn *connection,
	plan apiclient.Plan, path string, force bool) error {
	digest, err := projectDigest(p)
	if err != nil {
		return err
	}
	saved := newSavedPlan(env, plan)
	saved.Project = &savedPlanProject{Digest: digest}
	saved.Environment = environmentOf(p, envName, conn)
	if err := writeSaved(ctx, env, r, saved, plan, path, force, "alder project apply"); err != nil {
		return err
	}
	writef(env.Stderr, "alder: plan for environment %s saved to %s: %s\n", safe(envName), safe(path),
		plural(countSaved(plan), "change", "changes"))
	return nil
}

// saveInputPlan is alder plan --out: the plan of an LDIF document or of
// --changes, saved for alder apply --plan.
func saveInputPlan(ctx context.Context, env *Env, r *remote, in *planInput, conn *connection,
	plan apiclient.Plan, path string, force bool) error {
	// The saved change is the plan's record, which carries no expectation of
	// the input's own; saving it would drop the guard the plan showed.
	for i, c := range in.staged {
		if c.Expect != nil {
			return failf("plan_not_saved", "the plan was not saved to %s: change %d carries its own expect, which a saved plan does not keep; apply it with alder apply",
				safe(path), i+1)
		}
		// The point of saving a password change is that its value never
		// passes through the review: it is supplied to alder apply --plan.
		if c.Type == apiclient.ChangeRequestTypeSetpassword && c.NewPassword != nil {
			return failf("plan_not_saved", "the plan was not saved to %s: change %d sets the password of %s and carries the password; "+
				"leave newPassword out, and give it to alder apply --plan when the plan is applied",
				safe(path), i+1, safe(c.Dn))
		}
	}
	saved := newSavedPlan(env, plan)
	saved.Input = in.saved()
	saved.Environment = savedPlanEnvironment{Host: conn.label(), BindDN: conn.bindDN, ConfigBindDN: conn.configBindDN}
	if err := writeSaved(ctx, env, r, saved, plan, path, force, "alder apply"); err != nil {
		return err
	}
	writef(env.Stderr, "alder: plan for %s saved to %s: %s\n", safe(conn.label()), safe(path),
		plural(countSaved(plan), "change", "changes"))
	return nil
}

func newSavedPlan(env *Env, plan apiclient.Plan) savedPlan {
	return savedPlan{
		Format:       savedPlanFormat,
		Version:      savedPlanVersion,
		CreatedAt:    time.Now().UTC().Truncate(time.Second),
		AlderVersion: env.Version,
		Changes:      []apiclient.ChangeRequest{},
		Unchanged:    plan.Counts.Unchanged,
	}
}

// countSaved is how many of a plan's items a saved plan holds.
func countSaved(plan apiclient.Plan) int {
	n := 0
	for _, item := range plan.Items {
		if item.Record != nil && item.Baseline != nil {
			n++
		}
	}
	return n
}

// writeSaved fills in a saved plan's changes from the plan and writes it.
//
// Each change is the plan's own record. A modification also carries an
// expectation: the attributes it replaces, with the values the directory holds
// for them now. A deletion expects the entry exactly as it is now, and nothing
// else. The saved changes are then planned once, exactly as an apply will plan
// them, and the file is written only if that plan is the one shown: every
// change applies, none is a conflict. That closes the gap between the plan and
// the reads behind the expectations, and proves the file applies.
//
// applyWith names the command a change that cannot be saved is applied with
// instead.
func writeSaved(ctx context.Context, env *Env, r *remote, saved savedPlan, plan apiclient.Plan,
	path string, force bool, applyWith string) error {
	var names attributeNames
	var shown []apiclient.PlanItem
	for _, item := range plan.Items {
		if item.Record == nil || item.Baseline == nil {
			continue
		}
		change := *item.Record
		change.Baseline = nil
		switch item.Action {
		case apiclient.PlanActionAdd:
			// An add expects nothing: planning it where the entry now exists
			// is already a conflict.
		case apiclient.PlanActionModify:
			if names == nil {
				var err error
				if names, err = readAttributeNames(ctx, r); err != nil {
					return err
				}
			}
			expect, err := expectationFor(ctx, r, change, names)
			if err != nil {
				return err
			}
			change.Expect = expect
		case apiclient.PlanActionDelete:
			expect, err := expectationForDelete(ctx, r, change, applyWith)
			if err != nil {
				return err
			}
			change.Expect = expect
		case apiclient.PlanActionRename:
			expect, err := expectationForRename(ctx, r, change, item, applyWith)
			if err != nil {
				return err
			}
			change.Expect = expect
		case apiclient.PlanActionSetPassword:
			// Saved as the intent alone: this entry, and no other, gets a new
			// password, supplied at apply. The plan never returns a password,
			// and one planned with its value is not saved.
			if item.PasswordSuppliedAtApply == nil || !*item.PasswordSuppliedAtApply {
				return failf("plan_not_saved", "the plan was not saved to %s: the password change of %s was planned with its password; "+
					"leave newPassword out, and give it to alder apply --plan", safe(path), safe(item.Dn))
			}
			change.NewPassword = nil
			expect, err := expectationForIdentity(ctx, r, change, applyWith)
			if err != nil {
				return err
			}
			change.Expect = expect
		default:
			// Anything else is not something this file knows how to make
			// safe to keep: a password's value is never written down.
			return failf("plan_not_saved", "the plan was not saved to %s: %s of %s is not a change a saved plan holds; apply this one with %s",
				safe(path), item.Action, safe(item.Dn), applyWith)
		}
		if err := withheldValue(change, applyWith); err != nil {
			return failf("plan_not_saved", "the plan was not saved to %s: %s", safe(path), err)
		}
		saved.Changes = append(saved.Changes, change)
		shown = append(shown, item)
	}
	if len(saved.Changes) > 0 {
		// Only a plan that no longer holds is stale (exit 4): a failure to
		// ask is reported as itself, so a script retrying on 4 does not
		// retry a network failure.
		p, _, err := planSaved(ctx, r, saved.Changes)
		if err != nil {
			return err
		}
		if err := holds(p, len(saved.Changes)); err != nil {
			return &ExitError{Code: ExitStale, Local: "plan_not_saved",
				Message: fmt.Sprintf("the plan was not saved to %s: %s. Plan again", safe(path), err)}
		}
		// The expectations were read after the plan was shown, so they hold
		// whatever the directory held then. The saved changes' plan is of
		// that state; if it is not what was shown, someone changed the
		// directory in between, and saving would bind the reviewed plan to
		// a state nobody reviewed.
		if err := sameAsShown(plan, shown, p); err != nil {
			return &ExitError{Code: ExitStale, Local: "plan_not_saved",
				Message: fmt.Sprintf("the plan was not saved to %s: %s. Plan again", safe(path), err)}
		}
	}

	doc, err := json.MarshalIndent(saved, "", "  ")
	if err != nil {
		return failf("output", "cannot encode the saved plan: %v", err)
	}
	doc = append(doc, '\n')
	return writeFile(path, force, func(w io.Writer) error {
		if _, err := w.Write(doc); err != nil {
			return failf("output", "cannot write %s: %v", safe(path), err)
		}
		return nil
	}, func(f *os.File) error {
		data, err := io.ReadAll(io.LimitReader(f, int64(maxRequestBytes)+1))
		if err != nil {
			return failf("output", "cannot read back %s: %v", safe(path), err)
		}
		if _, err := decodeSavedPlan(data); err != nil {
			return failf("output", "the saved plan does not read back, so %s was not written: %v", safe(path), err)
		}
		return nil
	})
}

// attributeNames maps every name and OID of an attribute type, lowercased, to
// the name the directory returns it under.
type attributeNames map[string]string

// canonical is the name an attribute is returned under, for any of its names
// or its OID. A name the schema does not know is returned as it is.
func (n attributeNames) canonical(name string) string {
	if c, ok := n[strings.ToLower(name)]; ok {
		return c
	}
	return name
}

// readAttributeNames reads the directory's schema for the names of its
// attribute types. An expectation is checked by the name the entry returns
// (cn, never commonName or 2.5.4.3), so one written under another name would
// find nothing and expect the attribute absent, which always holds.
func readAttributeNames(ctx context.Context, r *remote) (attributeNames, error) {
	names, _, err := readSchemaNames(ctx, r)
	return names, err
}

// ownedAttributes are the attribute types the directory keeps, by the name
// it returns them under, lowercased: operational or NO-USER-MODIFICATION, as
// the schema resolves them through SUP. A desired-state plan never replaces
// one (plan.Reconcile skips them).
type ownedAttributes map[string]bool

// readSchemaNames is readAttributeNames, with the attribute types the
// directory keeps.
func readSchemaNames(ctx context.Context, r *remote) (attributeNames, ownedAttributes, error) {
	const what = "reading the directory's schema"
	res, err := r.api.GetSchemaWithResponse(ctx, nil)
	if err != nil {
		return nil, nil, transportFailure(ctx, what, err)
	}
	if res.StatusCode() != http.StatusOK {
		return nil, nil, r.refusal(ctx, what, res.HTTPResponse, res.Body)
	}
	if res.JSON200 == nil || res.JSON200.AttributeTypes == nil {
		return nil, nil, failf("unexpected_response", "Alder answered the schema request with no attribute types")
	}
	names, owned := attributeNames{}, ownedAttributes{}
	for _, at := range *res.JSON200.AttributeTypes {
		all := []string{at.Name, at.Oid}
		if at.Names != nil {
			all = append(all, *at.Names...)
		}
		for _, n := range all {
			if n != "" {
				names[strings.ToLower(n)] = at.Name
			}
		}
		if (at.Operational != nil && *at.Operational) || (at.NoUserModification != nil && *at.NoUserModification) {
			owned[strings.ToLower(at.Name)] = true
		}
	}
	return names, owned, nil
}

// expectationFor reads the entry a modification is about and returns what it
// holds for every attribute the modification touches, under the name the
// entry returns it by. An attribute it does not hold is expected absent.
func expectationFor(ctx context.Context, r *remote, change apiclient.ChangeRequest, names attributeNames) (*apiclient.ChangeExpectation, error) {
	res, err := r.api.GetEntryWithResponse(ctx, &apiclient.GetEntryParams{Dn: change.Dn, IncludeOperational: ptr(false)})
	if err != nil {
		return nil, transportFailure(ctx, "reading "+safe(change.Dn), err)
	}
	if res.StatusCode() == http.StatusNotFound {
		return nil, &ExitError{Code: ExitStale, Local: "plan_not_saved",
			Message: fmt.Sprintf("the plan was not saved: %s was removed while the plan was being saved. Plan again", safe(change.Dn))}
	}
	if res.StatusCode() != http.StatusOK || res.JSON200 == nil {
		return nil, r.refusal(ctx, "reading "+safe(change.Dn), res.HTTPResponse, res.Body)
	}
	expect := &apiclient.ChangeExpectation{Attributes: []apiclient.ChangeAttribute{}}
	seen := map[string]bool{}
	if change.Mods != nil {
		for _, m := range *change.Mods {
			name := names.canonical(m.Name)
			key := strings.ToLower(name)
			if seen[key] {
				continue
			}
			seen[key] = true
			held := apiclient.ChangeAttribute{Name: name, Values: []apiclient.AttributeValue{}}
			for _, a := range res.JSON200.Attributes {
				if !strings.EqualFold(names.canonical(a.Name), name) {
					continue
				}
				if a.Withheld != nil && *a.Withheld {
					return nil, failf("plan_not_saved", "the plan was not saved: %s of %s is sensitive, and its value cannot be expected",
						safe(m.Name), safe(change.Dn))
				}
				held.Values = append(held.Values, a.Values...)
			}
			expect.Attributes = append(expect.Attributes, held)
		}
	}
	return expect, nil
}

// expectationForDelete reads the entry a deletion is about and returns it as it
// is now, exhaustively: deleting it later is right only while it still holds
// exactly what the reviewer saw deleted. A sensitive attribute cannot be
// expected, and an exhaustive expectation does not count one, so an entry
// holding one is still saved; what it cannot be is restored by anyone.
func expectationForDelete(ctx context.Context, r *remote, change apiclient.ChangeRequest, applyWith string) (*apiclient.ChangeExpectation, error) {
	res, err := r.api.GetEntryWithResponse(ctx, &apiclient.GetEntryParams{Dn: change.Dn, IncludeOperational: ptr(false)})
	if err != nil {
		return nil, transportFailure(ctx, "reading "+safe(change.Dn), err)
	}
	if res.StatusCode() == http.StatusNotFound {
		return nil, &ExitError{Code: ExitStale, Local: "plan_not_saved",
			Message: fmt.Sprintf("the plan was not saved: %s was removed while the plan was being saved. Plan again", safe(change.Dn))}
	}
	if res.StatusCode() != http.StatusOK || res.JSON200 == nil {
		return nil, r.refusal(ctx, "reading "+safe(change.Dn), res.HTTPResponse, res.Body)
	}
	expect := &apiclient.ChangeExpectation{Attributes: []apiclient.ChangeAttribute{}, Exhaustive: ptr(true)}
	for _, a := range res.JSON200.Attributes {
		if a.Withheld != nil && *a.Withheld {
			continue
		}
		for _, v := range a.Values {
			if v.Text == nil && v.Base64 == nil {
				return nil, failf("plan_not_saved", "the plan was not saved: a value of %s on %s was not read whole; apply this one with %s",
					safe(a.Name), safe(change.Dn), applyWith)
			}
		}
		expect.Attributes = append(expect.Attributes, apiclient.ChangeAttribute{Name: a.Name, Values: a.Values})
	}
	return expect, nil
}

// identityAttributes are the attributes a server keeps to name an entry for
// its whole life, whatever DN it has: entryUUID on OpenLDAP (RFC 4530),
// nsUniqueId on 389 DS.
var identityAttributes = []string{"entryUUID", "nsUniqueId"}

func isIdentityAttribute(name string) bool {
	for _, a := range identityAttributes {
		if strings.EqualFold(a, name) {
			return true
		}
	}
	return false
}

// expectationForRename reads the entry a rename is about and returns what
// binds it to the entry the reviewer saw move: its identity attribute, the
// values of the attributes in its current RDN, which a rename with
// deleteoldrdn removes, and how many entries are below it, which it moves
// with it. Its other attributes are not expected: a move is about place, and
// an edit to one of them does not change what was reviewed. An entry whose
// identity this bind cannot read is not saved, never matched by content.
func expectationForRename(ctx context.Context, r *remote, change apiclient.ChangeRequest, item apiclient.PlanItem,
	applyWith string) (*apiclient.ChangeExpectation, error) {
	notSaved := func(format string, a ...any) error {
		return failf("plan_not_saved", "the plan was not saved: "+format+"; apply this one with %s",
			append(a, applyWith)...)
	}
	below := 0
	if item.Subordinates != nil {
		if item.Subordinates.Truncated {
			return nil, notSaved("%s has at least %d entries below it, more than a saved plan counts",
				safe(change.Dn), item.Subordinates.Count)
		}
		below = item.Subordinates.Count
	}
	name, err := dn.Parse(change.Dn)
	if err != nil {
		return nil, failf("plan_not_saved", "the plan was not saved: %s is not a DN: %v", safe(change.Dn), err)
	}
	res, err := r.api.GetEntryWithResponse(ctx, &apiclient.GetEntryParams{Dn: change.Dn, IncludeOperational: ptr(true)})
	if err != nil {
		return nil, transportFailure(ctx, "reading "+safe(change.Dn), err)
	}
	if res.StatusCode() == http.StatusNotFound {
		return nil, &ExitError{Code: ExitStale, Local: "plan_not_saved",
			Message: fmt.Sprintf("the plan was not saved: %s was removed while the plan was being saved. Plan again", safe(change.Dn))}
	}
	if res.StatusCode() != http.StatusOK || res.JSON200 == nil {
		return nil, r.refusal(ctx, "reading "+safe(change.Dn), res.HTTPResponse, res.Body)
	}
	expect := &apiclient.ChangeExpectation{Attributes: []apiclient.ChangeAttribute{}, Subordinates: ptr(below)}
	held := func(attr string) (apiclient.ChangeAttribute, bool, error) {
		out := apiclient.ChangeAttribute{Name: attr, Values: []apiclient.AttributeValue{}}
		found := false
		for _, a := range res.JSON200.Attributes {
			if !strings.EqualFold(schema.BaseName(a.Name), attr) {
				continue
			}
			if a.Withheld != nil && *a.Withheld {
				return out, false, notSaved("%s of %s was withheld, and its value cannot be expected", safe(a.Name), safe(change.Dn))
			}
			for _, v := range a.Values {
				if v.Text == nil && v.Base64 == nil {
					return out, false, notSaved("a value of %s on %s was not read whole", safe(a.Name), safe(change.Dn))
				}
			}
			out.Name = a.Name
			out.Values = append(out.Values, a.Values...)
			found = found || len(a.Values) > 0
		}
		return out, found, nil
	}
	identified := false
	for _, attr := range identityAttributes {
		a, found, err := held(attr)
		if err != nil {
			return nil, err
		}
		if found {
			expect.Attributes = append(expect.Attributes, a)
			identified = true
			break
		}
	}
	if !identified {
		return nil, notSaved("%s has no entryUUID or nsUniqueId this bind can read, so the entry the plan moves cannot be told apart from another later given its name",
			safe(change.Dn))
	}
	seen := map[string]bool{}
	for _, ava := range name.RDN() {
		key := strings.ToLower(ava.Type)
		if seen[key] {
			continue
		}
		seen[key] = true
		a, _, err := held(ava.Type)
		if err != nil {
			return nil, err
		}
		expect.Attributes = append(expect.Attributes, a)
	}
	return expect, nil
}

// expectationForIdentity reads the entry a password change is about and
// returns its identity attribute, and nothing else: the change is bound to
// the entry the reviewer saw, so a deleted and re-created entry with the same
// DN makes the plan stale. An entry whose identity this bind cannot read is
// not saved.
func expectationForIdentity(ctx context.Context, r *remote, change apiclient.ChangeRequest, applyWith string) (*apiclient.ChangeExpectation, error) {
	notSaved := func(format string, a ...any) error {
		return failf("plan_not_saved", "the plan was not saved: "+format+"; apply this one with %s",
			append(a, applyWith)...)
	}
	res, err := r.api.GetEntryWithResponse(ctx, &apiclient.GetEntryParams{Dn: change.Dn, IncludeOperational: ptr(true)})
	if err != nil {
		return nil, transportFailure(ctx, "reading "+safe(change.Dn), err)
	}
	if res.StatusCode() == http.StatusNotFound {
		return nil, &ExitError{Code: ExitStale, Local: "plan_not_saved",
			Message: fmt.Sprintf("the plan was not saved: %s was removed while the plan was being saved. Plan again", safe(change.Dn))}
	}
	if res.StatusCode() != http.StatusOK || res.JSON200 == nil {
		return nil, r.refusal(ctx, "reading "+safe(change.Dn), res.HTTPResponse, res.Body)
	}
	for _, attr := range identityAttributes {
		out := apiclient.ChangeAttribute{Name: attr, Values: []apiclient.AttributeValue{}}
		for _, a := range res.JSON200.Attributes {
			if !strings.EqualFold(schema.BaseName(a.Name), attr) || (a.Withheld != nil && *a.Withheld) {
				continue
			}
			for _, v := range a.Values {
				if v.Text == nil && v.Base64 == nil {
					return nil, notSaved("a value of %s on %s was not read whole", safe(a.Name), safe(change.Dn))
				}
			}
			out.Name = a.Name
			out.Values = append(out.Values, a.Values...)
		}
		if len(out.Values) > 0 {
			return &apiclient.ChangeExpectation{Attributes: []apiclient.ChangeAttribute{out}}, nil
		}
	}
	return nil, notSaved("%s has no entryUUID or nsUniqueId this bind can read, so the entry whose password the plan sets cannot be told apart from another later given its name",
		safe(change.Dn))
}

// withheldValue finds a value the server withheld from the plan: only its size
// is there, and a file holding it could not be applied. applyWith names the
// command that applies such a change instead.
func withheldValue(change apiclient.ChangeRequest, applyWith string) error {
	check := func(name string, values []apiclient.AttributeValue) error {
		for _, v := range values {
			if v.Text == nil && v.Base64 == nil {
				return fmt.Errorf("a value of %s on %s was withheld from the plan; apply this one with %s",
					safe(name), safe(change.Dn), applyWith)
			}
		}
		return nil
	}
	if change.Attributes != nil {
		for _, a := range *change.Attributes {
			if err := check(a.Name, a.Values); err != nil {
				return err
			}
		}
	}
	if change.Mods != nil {
		for _, m := range *change.Mods {
			if m.Values != nil {
				if err := check(m.Name, *m.Values); err != nil {
					return err
				}
			}
		}
	}
	if change.Expect != nil {
		for _, a := range change.Expect.Attributes {
			if err := check(a.Name, a.Values); err != nil {
				return err
			}
		}
	}
	return nil
}

// planSaved plans a saved plan's changes as they are written.
func planSaved(ctx context.Context, r *remote, changes []apiclient.ChangeRequest) (apiclient.Plan, []byte, error) {
	sent := append([]apiclient.ChangeRequest{}, changes...)
	return requestPlan(ctx, r, apiclient.PlanRequest{Changes: &sent, Reconcile: ptr(false)})
}

// sameAsShown compares the plan of the saved changes, made from the state
// their expectations were read from, with the plan that was shown, item by
// item: each change must still be the same action with the same effect on
// group membership and the same references found to it. Those are what a
// plan says about the directory as it found it; the rest of an item is the
// change itself, which is the same record in both.
//
// An item carries references only where some were found, so where both plans
// searched for them, and neither search was cut short, an item without is
// one with none. A search cut short, or not made, compares nothing.
func sameAsShown(shownPlan apiclient.Plan, shown []apiclient.PlanItem, fresh apiclient.Plan) error {
	searched := func(p apiclient.Plan) bool {
		return p.Impact != nil && p.Impact.References.Analysed && !p.Impact.References.Truncated
	}
	compareReferences := searched(shownPlan) && searched(fresh)
	references := func(item apiclient.PlanItem) (int, int) {
		if item.References == nil {
			return 0, 0
		}
		return item.References.Count, item.References.Dangling
	}
	byIndex := make(map[int]apiclient.PlanItem, len(fresh.Items))
	for _, item := range fresh.Items {
		byIndex[item.Index] = item
	}
	for i, was := range shown {
		now, ok := byIndex[i]
		moved := func(what string) error {
			return fmt.Errorf("%s changed after the plan was shown: %s", safe(was.Dn), what)
		}
		wasCount, wasDangling := references(was)
		nowCount, nowDangling := references(now)
		switch {
		case !ok:
			return moved("it is not in the plan of the saved changes")
		case now.Action != was.Action:
			return moved(fmt.Sprintf("it is now a %s, and was shown as a %s", now.Action, was.Action))
		case membershipKey(now.Membership) != membershipKey(was.Membership):
			return moved("what it does to group membership is not what was shown")
		case compareReferences && (nowCount != wasCount || nowDangling != wasDangling):
			return moved("the references found to it are not the ones shown")
		case subordinatesKey(now.Subordinates) != subordinatesKey(was.Subordinates):
			return moved("the number of entries below it is not the one shown")
		}
	}
	return nil
}

// subordinatesKey is a plan item's count of the entries below it, as one
// comparable string.
func subordinatesKey(c *apiclient.CountResult) string {
	if c == nil {
		return ""
	}
	return fmt.Sprintf("%d/%t", c.Count, c.Truncated)
}

// membershipKey is a plan item's membership changes as one comparable string,
// whatever order the attributes and values are listed in.
func membershipKey(changes *[]apiclient.PlanMembershipChange) string {
	if changes == nil {
		return ""
	}
	var parts []string
	for _, c := range *changes {
		if len(c.Gained) == 0 && len(c.Removed) == 0 {
			continue
		}
		gained := append([]string{}, c.Gained...)
		removed := append([]string{}, c.Removed...)
		sort.Strings(gained)
		sort.Strings(removed)
		parts = append(parts, strings.ToLower(c.Attribute)+"\x00+"+strings.Join(gained, "\x00")+"\x00-"+strings.Join(removed, "\x00"))
	}
	sort.Strings(parts)
	return strings.Join(parts, "\x01")
}

// holds reports whether a plan of n saved changes applies each of them.
func holds(p apiclient.Plan, n int) error {
	if b := blocked(p); b > 0 {
		return fmt.Errorf("%s: the directory changed after the plan was made",
			plural(b, "change no longer holds", "changes no longer hold"))
	}
	if a := applicable(p); a != n {
		return fmt.Errorf("%d of %s would apply: the directory changed after the plan was made", a, plural(n, "change", "changes"))
	}
	return nil
}

// readSavedPlan reads a saved plan file, strictly: a bare alder-plan, or an
// alder-signed envelope whose payload is one.
//
// A signature that does not match is refused whatever was asked (8): nothing
// should read a plan that changed after it was signed. With trusted keys
// named, the plan must also carry a valid signature by one of them, or it is
// refused (3): naming keys on an apply asks for the plan's origin to be
// established, so an unsigned plan or a stranger's signature does not do.
// Without them, an envelope is unwrapped and its signature reported as
// unchecked, and an unsigned plan reads as it always has.
//
// minSigners above one asks for that many valid signatures by distinct
// trusted keys: a two-person rule in plain CI. Fewer is refused (3) like an
// untrusted signature. It needs trusted keys, and no more than were named,
// or no plan could ever meet it.
//
// The signature reported is what the apply's output carries: nil for an
// unsigned plan that nobody asked to be signed. It is returned beside a
// refusal too, so the refusal's JSON says what the signature amounted to.
func readSavedPlan(env *Env, path string, trustedPaths []string, minSigners int) (*savedPlan, *verifyEnvelope, error) {
	if err := checkMinSigners(minSigners, trustedPaths); err != nil {
		return nil, nil, err
	}
	var trusted signing.TrustedKeys
	if len(trustedPaths) > 0 {
		var err error
		if trusted, err = signing.LoadTrustedKeys(trustedPaths); err != nil {
			return nil, nil, failf("key", "%v", err)
		}
		if len(trusted) == 0 {
			// Only blank paths: refusing everything would be the answer, and
			// a confusing one.
			return nil, nil, usagef("--trusted-keys names no key")
		}
		if minSigners > len(trusted) {
			return nil, nil, usagef("--min-signers %d, but --trusted-keys names %s: no plan could meet it",
				minSigners, plural(len(trusted), "key", "keys"))
		}
	}
	// An envelope indents the plan inside it, so it may be a little larger
	// than the plan; the plan itself is held to the plan's limit below.
	data, _, err := env.readInput(path, "the saved plan", int64(maxRequestBytes)+(1<<16))
	if err != nil {
		return nil, nil, err
	}
	invalid := func(err error) error {
		return &ExitError{Code: ExitNotApplicable, Local: "saved_plan_invalid",
			Message: fmt.Sprintf("%s is not a saved plan this release reads: %s", safe(path), safe(err.Error()))}
	}

	document := bytes.TrimSpace(data)
	if !signing.IsEnvelope(document) {
		if trusted != nil {
			return nil, &verifyEnvelope{Status: string(signing.Unsigned)}, notApplicable("unsigned",
				"not applied: %s carries no signature, and --trusted-keys asks for a plan signed by one of those keys", safe(path))
		}
		saved, err := decodeSavedPlan(data)
		if err != nil {
			return nil, nil, invalid(err)
		}
		return saved, nil, nil
	}

	envelope, err := signing.Decode(document)
	if err != nil {
		return nil, nil, failf("signature_invalid", "not applied: %s: %s", safe(path), safe(err.Error()))
	}
	result := signing.Verify(envelope, trusted)
	report := &verifyEnvelope{Status: string(result.Status), Signers: result.Signers, Detail: result.Detail,
		Payload: payloadSummary(envelope.Payload)}
	switch {
	case result.Status == signing.Invalid:
		return nil, report, failf("signature_invalid", "not applied: %s: %s", safe(path), safe(result.Detail))
	case trusted == nil:
		// "untrusted" would read as "checked, by a key nobody named": nothing
		// was checked at all.
		report.Status = statusUnchecked
		report.Detail = "no --trusted-keys was given, so no signature was checked"
	case result.Status != signing.Verified:
		return nil, report, notApplicable("signature_untrusted",
			"not applied: %s is signed by no key --trusted-keys names", safe(path))
	case trustedSigners(result) < minSigners:
		return nil, report, notApplicable("signatures_too_few",
			"not applied: %s is signed by %s --trusted-keys names, and --min-signers asks for %d",
			safe(path), plural(trustedSigners(result), "key", "keys"), minSigners)
	}
	// The envelope's own keys are read as exactly as the plan's: a key
	// twice there, such as a second payload, would be one more way for the
	// file to say one thing to a person and another to Alder.
	if err := exactKeys(document, reflect.TypeOf(signing.Envelope{})); err != nil {
		return nil, report, invalid(err)
	}
	if format, _ := report.Payload["format"].(string); format != savedPlanFormat {
		return nil, report, invalid(fmt.Errorf("the signed document is %s, not a saved plan", describeFormat(format)))
	}
	var payload bytes.Buffer
	if err := json.Compact(&payload, envelope.Payload); err != nil {
		return nil, report, invalid(err)
	}
	saved, err := decodeSavedPlan(payload.Bytes())
	if err != nil {
		return nil, report, invalid(fmt.Errorf("the signed document is not a saved plan: %w", err))
	}
	return saved, report, nil
}

// trustedSigners counts the distinct trusted keys whose signatures verified.
// alder sign will not add a key's signature twice, but a file can be edited
// to carry one twice, so the count is by key id: one reviewer is never two.
// checkMinSigners refuses a --min-signers no document could meet, before
// anything is read: apply --plan and verify share it, so the two-person rule
// means the same on both.
func checkMinSigners(minSigners int, trustedPaths []string) error {
	named := false
	for _, p := range trustedPaths {
		if strings.TrimSpace(p) != "" {
			named = true
		}
	}
	switch {
	case minSigners < 0:
		return usagef("--min-signers is a number of keys, and cannot be negative")
	case minSigners > 0 && !named:
		return usagef("--min-signers counts signatures by --trusted-keys, and none was given")
	case minSigners > signing.MaxSignatures:
		return usagef("--min-signers %d: a signed document carries at most %d signatures", minSigners, signing.MaxSignatures)
	}
	return nil
}

func trustedSigners(r signing.Result) int {
	seen := map[string]bool{}
	for _, s := range r.Signers {
		if s.Trusted {
			seen[strings.ToLower(s.KeyID)] = true
		}
	}
	return len(seen)
}

// describeFormat names a document's format for a refusal, bounded.
func describeFormat(format string) string {
	if format == "" {
		return "a document with no format"
	}
	if len(format) > 64 {
		format = format[:64] + "..."
	}
	return fmt.Sprintf("a document of format %s", safe(format))
}

// statusUnchecked is a saved plan's signature status when no --trusted-keys
// was given: the signature was read, never checked.
const statusUnchecked = "unchecked"

// renderSignature says, in the header of the plan shown, who signed the
// saved plan and what that amounted to. An unsigned plan shows nothing.
func renderSignature(w io.Writer, sig *verifyEnvelope) {
	if sig == nil {
		return
	}
	switch signing.Status(sig.Status) {
	case signing.Verified:
		writef(w, "Signed plan: verified against --trusted-keys\n")
	default:
		writef(w, "Signed plan: signature not checked (no --trusted-keys given)\n")
	}
	for _, s := range sig.Signers {
		// A signature by a key nobody named was never checked, verified
		// header or not: anyone can add one, with any signer label.
		trust := "not checked"
		if s.Trusted {
			trust = "trusted"
		}
		writef(w, "  %s  %s  %s %s%s\n", safe(s.KeyID), trust, safe(s.Signer), safe(s.SignedAt), unsignedLabelNote(s))
	}
	writeln(w)
}

// unsignedLabelNote marks a trusted signature whose label and time are not
// covered by it: a version 1 signature, made by a release before 1.44.
func unsignedLabelNote(s signing.Signer) string {
	if s.Trusted && !s.MetadataSigned {
		return "  (label and time not signed: an older signature)"
	}
	return ""
}

// decodeSavedPlan refuses anything it does not know rather than half-reading
// it, as the recovery bundle's reader does.
func decodeSavedPlan(data []byte) (*savedPlan, error) {
	if len(data) > maxRequestBytes {
		return nil, fmt.Errorf("it is larger than %d bytes", maxRequestBytes)
	}
	// encoding/json matches a key in any case and keeps the last of two, so a
	// file could say one thing to a person and another to this reader.
	if err := exactKeys(data, reflect.TypeOf(savedPlan{})); err != nil {
		return nil, err
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	var s savedPlan
	if err := dec.Decode(&s); err != nil {
		return nil, err
	}
	if dec.More() {
		return nil, fmt.Errorf("it holds more than one JSON document")
	}
	switch {
	case s.Format != savedPlanFormat:
		return nil, fmt.Errorf("its format is %q, not %q", s.Format, savedPlanFormat)
	case s.Version != savedPlanVersion:
		return nil, fmt.Errorf("it is version %d; this release reads version %d", s.Version, savedPlanVersion)
	case s.Changes == nil:
		return nil, fmt.Errorf("it has no changes list")
	case (s.Project == nil) == (s.Input == nil):
		return nil, fmt.Errorf("it must name either the project or the input it was made from")
	case s.Environment.Host == "":
		return nil, fmt.Errorf("it does not name the directory it was made against")
	case s.Project != nil && s.Environment.Name == "":
		return nil, fmt.Errorf("it does not name the environment it was made for")
	case s.Project != nil && !strings.HasPrefix(s.Project.Digest, "sha256:"):
		return nil, fmt.Errorf("it does not name the project it was made from")
	case s.Input != nil && s.Environment.Name != "":
		return nil, fmt.Errorf("it names an environment, which only a project's plan has")
	case s.Input != nil && (s.Input.Kind != "ldif" && s.Input.Kind != "changes" || !strings.HasPrefix(s.Input.Digest, "sha256:")):
		return nil, fmt.Errorf("it does not say which input it was made from")
	}
	for i, c := range s.Changes {
		switch {
		case c.Baseline != nil:
			return nil, fmt.Errorf("change %d carries a baseline, which no saved plan holds", i+1)
		case c.Type == apiclient.ChangeRequestTypeAdd:
		case c.Type == apiclient.ChangeRequestTypeModify:
			// An expectation that names nothing always holds. That every
			// attribute changed is expected is checked once the schema can
			// say which names are one attribute (expectsWhatItChanges).
			if c.Expect == nil || len(c.Expect.Attributes) == 0 {
				return nil, fmt.Errorf("change %d is a modification with no expectation", i+1)
			}
		case c.Type == apiclient.ChangeRequestTypeDelete && s.Input != nil:
			// A project never deletes, so its saved plan never holds one.
			if c.Expect == nil || c.Expect.Exhaustive == nil || !*c.Expect.Exhaustive {
				return nil, fmt.Errorf("change %d is a deletion that does not expect the entry exactly", i+1)
			}
		case c.Type == apiclient.ChangeRequestTypeModrdn && s.Input != nil:
			// A project never renames either.
			if !expectsIdentity(c.Expect) {
				return nil, fmt.Errorf("change %d is a rename that does not expect the entry's identity and what is below it", i+1)
			}
		case c.Type == apiclient.ChangeRequestTypeSetpassword && s.Input != nil:
			// Nor sets a password. The password is never in the file: it is
			// supplied when the plan is applied.
			switch {
			case c.NewPassword != nil:
				return nil, fmt.Errorf("change %d is a password change that carries a password, which a saved plan never holds", i+1)
			case c.Attributes != nil || c.Mods != nil || c.NewRdn != nil || c.DeleteOldRdn != nil || c.NewSuperior != nil:
				return nil, fmt.Errorf("change %d is a password change with fields a password change does not have", i+1)
			case !expectsIdentityOnly(c.Expect):
				return nil, fmt.Errorf("change %d is a password change that does not expect the entry's identity", i+1)
			}
		default:
			return nil, fmt.Errorf("change %d is a %s, which this saved plan does not hold", i+1, c.Type)
		}
		if err := withheldValue(c, "alder apply"); err != nil {
			return nil, err
		}
	}
	return &s, nil
}

// expectsIdentity reports whether a saved rename's expectation binds the
// entry: a value of its identity attribute, and the count of what is below
// it.
func expectsIdentity(e *apiclient.ChangeExpectation) bool {
	if e == nil || e.Subordinates == nil || (e.Exhaustive != nil && *e.Exhaustive) {
		return false
	}
	for _, a := range e.Attributes {
		if isIdentityAttribute(schema.BaseName(a.Name)) && len(a.Values) > 0 {
			return true
		}
	}
	return false
}

// expectsIdentityOnly reports whether a saved password change's expectation
// binds the entry by its identity attribute, and is about nothing else.
func expectsIdentityOnly(e *apiclient.ChangeExpectation) bool {
	if e == nil || e.Subordinates != nil || (e.Exhaustive != nil && *e.Exhaustive) ||
		e.Definitions != nil || len(e.Attributes) != 1 {
		return false
	}
	a := e.Attributes[0]
	return isIdentityAttribute(schema.BaseName(a.Name)) && len(a.Values) > 0
}

// matchSaved refuses a saved plan made for another environment, directory,
// bind or project, before anything is sent.
func matchSaved(path string, s *savedPlan, p *project.Project, envName string, conn *connection) error {
	want := environmentOf(p, envName, conn)
	refuse := func(format string, a ...any) error {
		return &ExitError{Code: ExitNotApplicable, Local: "saved_plan_mismatch",
			Message: fmt.Sprintf("not applied: %s ", safe(path)) + fmt.Sprintf(format, a...)}
	}
	if s.Project == nil {
		return refuse("was saved by alder plan, not from a project: apply it with alder apply --plan")
	}
	got := s.Environment
	switch {
	case got.Name != want.Name:
		return refuse("was made for environment %s, not %s", safe(got.Name), safe(want.Name))
	case got.Host != want.Host:
		return refuse("was made against %s; environment %s is now %s", safe(got.Host), safe(want.Name), safe(want.Host))
	case !strings.EqualFold(got.BindDN, want.BindDN):
		return refuse("was made binding as %s; environment %s now binds as %s", safe(got.BindDN), safe(want.Name), safe(want.BindDN))
	case !strings.EqualFold(got.ConfigBindDN, want.ConfigBindDN):
		return refuse("was made %s; environment %s now binds for configuration %s",
			configBindMade(got.ConfigBindDN), safe(want.Name), configBindNow(want.ConfigBindDN))
	case (got.Rebase == nil) != (want.Rebase == nil) ||
		(got.Rebase != nil && (got.Rebase.From != want.Rebase.From || got.Rebase.To != want.Rebase.To)):
		return refuse("was made with another suffix for environment %s than alder.yaml now gives it", safe(want.Name))
	}
	digest, err := projectDigest(p)
	if err != nil {
		return err
	}
	if digest != s.Project.Digest {
		return refuse("was made from other project files than %s now describes: plan this version and review it", safe(p.File))
	}
	return nil
}

// matchSavedInput refuses, before anything is sent, a saved plan that alder
// apply --plan is not the command for, or that was made against another
// directory or as someone else.
func matchSavedInput(path string, s *savedPlan, conn *connection) error {
	refuse := func(format string, a ...any) error {
		return &ExitError{Code: ExitNotApplicable, Local: "saved_plan_mismatch",
			Message: fmt.Sprintf("not applied: %s ", safe(path)) + fmt.Sprintf(format, a...)}
	}
	got := s.Environment
	switch {
	case s.Input == nil:
		return refuse("is a project's plan, for environment %s: apply it with alder project apply --env %s --plan",
			safe(got.Name), safe(got.Name))
	case got.Host != conn.label():
		return refuse("was made against %s, not %s", safe(got.Host), safe(conn.label()))
	case !strings.EqualFold(got.BindDN, conn.bindDN):
		return refuse("was made binding as %s, not %s", safe(got.BindDN), safe(conn.bindDN))
	case !strings.EqualFold(got.ConfigBindDN, conn.configBindDN):
		now := "without one"
		if conn.configBindDN != "" {
			now = safe(conn.configBindDN)
		}
		if got.ConfigBindDN == "" {
			return refuse("was made without --config-bind-dn, not with %s", now)
		}
		return refuse("was made with --config-bind-dn %s, not %s", safe(got.ConfigBindDN), now)
	}
	return nil
}

// configBindMade and configBindNow say which configuration identity a
// project's saved plan was made with, and which its environment now has.
func configBindMade(dn string) string {
	if dn == "" {
		return "with no config-bind-dn"
	}
	return "binding for configuration as " + safe(dn)
}

func configBindNow(dn string) string {
	if dn == "" {
		return "without config-bind-dn"
	}
	return "as " + safe(dn)
}

// applySavedInput is alder apply --plan: a plan alder plan --out saved, its
// changes planned as they are written, shown, confirmed and applied with that
// plan's baselines. The file is the whole input.
func applySavedInput(ctx context.Context, env *Env, conn *connection, o planOptions, flags *pflag.FlagSet,
	args []string, envelope *applyEnvelope) error {
	switch {
	case len(args) > 0 || o.changes != "" || o.recovery != "" || o.pkg != "":
		return usagef("--plan is the input: give no LDIF document, no --changes, no --recovery and no --package with it")
	case flags.Changed("mode") || flags.Changed("schema-target") || o.allowOriginMismatch:
		return usagef("--mode, --schema-target and --allow-origin-mismatch describe an input, and --plan is already planned")
	case o.plan == "-":
		return usagef("--plan needs a file: standard input may be needed to confirm")
	case o.recoveryOut == "-":
		return usagef("--recovery-out needs a file: standard output carries the plan and the result")
	case o.force && o.recoveryOut == "":
		return usagef("--force replaces the --recovery-out file, and none was given")
	case o.newPasswordFile != "" && o.newPasswordStdin:
		return usagef("--new-password-file and --new-password-stdin are two answers to one question; give one")
	case o.newPasswordStdin && conn.bindPasswordStdin:
		return usagef("standard input cannot carry both the bind password and the new passwords; " +
			"use --new-password-file (a file descriptor such as /dev/fd/3 works) for the new passwords")
	}
	if err := refuseExisting(o.recoveryOut, o.force); err != nil {
		return err
	}
	if err := conn.check(false); err != nil {
		return err
	}
	// The file is read and matched first, so a file that is not this
	// directory's plan is refused as such (exit 3) whether or not there is
	// anyone to confirm it.
	saved, sig, err := readSavedPlan(env, o.plan, o.trusted, o.minSigners)
	envelope.Signature = sig
	if err != nil {
		return err
	}
	if err := matchSavedInput(o.plan, saved, conn); err != nil {
		return err
	}

	writef(env.Stderr, "alder: applying the plan saved in %s at %s to %s through %s\n",
		safe(o.plan), saved.CreatedAt.Format(time.RFC3339), safe(conn.label()), safe(conn.apiURL))
	out := env.Stdout
	if o.json {
		out = env.Stderr
	}
	renderSignature(out, envelope.Signature)
	if len(saved.Changes) == 0 {
		writeln(out, "Nothing to apply: the saved plan holds no change.")
		return nil
	}
	// The passwords are taken before anything is read from the directory, so
	// a wrong count is refused with nothing asked of it. They go into the
	// changes sent, and nowhere else.
	changes, err := withNewPasswords(ctx, env, o, saved.Changes)
	if err != nil {
		return err
	}

	ctx, cancel := conn.bound(ctx)
	defer cancel()
	r, err := conn.open(ctx, env)
	if err != nil {
		return err
	}
	defer r.close()

	names, err := readAttributeNames(ctx, r)
	if err != nil {
		return err
	}
	if err := expectsWhatItChanges(o.plan, changes, names); err != nil {
		return err
	}
	// Planned with the passwords, in the session that applies, so the
	// baselines bind the secrets that are sent: the plan made when the file
	// was saved bound none.
	plan, raw, err := planSaved(ctx, r, changes)
	if err != nil {
		return err
	}
	if why := holds(plan, len(changes)); why != nil {
		envelope.Plan = compactJSON(raw)
		renderPlan(out, plan, !o.summary)
		return &ExitError{Code: ExitStale, Local: "saved_plan_stale",
			Message: fmt.Sprintf("not applied: the plan saved in %s no longer holds: %s. Nothing was written; plan again and review",
				safe(o.plan), why)}
	}
	return applyReviewed(ctx, env, r, plan, raw, changes, applySettings{
		target:       conn.label(),
		summary:      o.summary,
		yes:          o.yes,
		allowDeletes: o.allowDeletes,
		recoveryOut:  o.recoveryOut,
		force:        o.force,
		canAsk:       !conn.bindPasswordStdin && !o.newPasswordStdin && env.Interactive(),
		review:       "Review the saved plan, then run apply with --yes",
	}, out, envelope)
}
