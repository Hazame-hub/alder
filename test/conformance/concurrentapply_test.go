//go:build conformance

package conformance

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/hazame-hub/alder/internal/api"
	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/directory/ldapdriver"
	"github.com/hazame-hub/alder/internal/dn"
	"github.com/hazame-hub/alder/internal/filter"
	"github.com/hazame-hub/alder/internal/plan"
)

// Two applies of plans made from the same state.
//
// The baseline is checked against a fresh read and the write follows, and the
// two used to be separate operations: two sessions applying plans made from
// the same state both passed the check and both wrote, the second silently
// replacing the first -- fourteen times in fifteen in the review that found
// it. The write now carries its condition to the directory, as an assertion
// where the server offers the control and as a self-checking modify where it
// does not, and these cases race it on both servers from one table.

// concBase creates the scratch branch this file works under and removes it,
// with everything below it, whatever happens.
func concBase(t *testing.T, sess directory.Session) dn.DN {
	t.Helper()
	base := mustDN(t, "ou=fix2-conc,"+suffix)
	clearConcBase(sess, base)
	if err := sess.Apply(ctx(t), directory.ChangeRecord{
		DN: base, Type: directory.ChangeAdd,
		Attrs: []directory.Attribute{
			{Name: "objectClass", Values: bs("top", "organizationalUnit")},
			{Name: "ou", Values: bs("fix2-conc")},
		},
	}); err != nil {
		t.Fatalf("creating %s: %v", base, err)
	}
	t.Cleanup(func() { clearConcBase(sess, base) })
	return base
}

func clearConcBase(sess directory.Session, base dn.DN) {
	c := context.Background()
	if res, err := sess.Search(c, directory.SearchRequest{
		BaseDN: base, Scope: directory.ScopeOneLevel, Filter: filter.Present("objectClass"), Limit: 500,
	}); err == nil {
		for _, e := range res.Entries {
			_ = sess.Apply(c, directory.ChangeRecord{DN: e.DN, Type: directory.ChangeDelete})
		}
	}
	_ = sess.Apply(c, directory.ChangeRecord{DN: base, Type: directory.ChangeDelete})
}

// concPerson adds a person under base holding a title and a display name.
func concPerson(t *testing.T, sess directory.Session, base dn.DN, name string) dn.DN {
	t.Helper()
	target, err := base.ChildAttr("cn", name)
	if err != nil {
		t.Fatalf("building a DN: %v", err)
	}
	if err := sess.Apply(ctx(t), directory.ChangeRecord{
		DN: target, Type: directory.ChangeAdd,
		Attrs: []directory.Attribute{
			{Name: "objectClass", Values: bs("top", "person", "organizationalPerson", "inetOrgPerson")},
			{Name: "cn", Values: bs(name)},
			{Name: "sn", Values: bs("Race")},
			{Name: "title", Values: bs("Engineer", "Mentor")},
			{Name: "displayName", Values: bs("Before")},
		},
	}); err != nil {
		t.Fatalf("adding %s: %v", target, err)
	}
	return target
}

// The race through Alder itself: two Alder instances -- two processes, as far
// as the directory can tell, each with its own plan key -- each plan the same
// change from the same state with a different outcome, and apply at the same
// moment. Exactly one may win; the other is told its plan is stale, and the
// directory holds the winner's change and nothing of the loser's.
func TestConcurrentAppliesFromTheSameStateOneWinsOneIsStale(t *testing.T) {
	const rounds = 8
	cases := []struct {
		name string
		// change is the change request a session plans, given a value that
		// differs between the two sessions.
		change func(target dn.DN, value string) string
		// holds reports what the directory holds afterwards: the value the
		// winner set, or "" for an entry that is gone.
		holds func(t *testing.T, sess directory.Session, target dn.DN) string
	}{
		{
			name: "replace a multi-valued attribute",
			change: func(target dn.DN, value string) string {
				return fmt.Sprintf(`{"dn":%q,"type":"modify","mods":[{"op":"replace","name":"title","values":[{"text":%q}]}]}`,
					target.String(), value)
			},
			holds: func(t *testing.T, sess directory.Session, target dn.DN) string {
				e, err := sess.Read(ctx(t), target, []string{"title"})
				if err != nil {
					t.Fatalf("reading %s: %v", target, err)
				}
				return strings.Join(e.GetStrings("title"), "|")
			},
		},
		{
			name: "replace a single-valued attribute",
			change: func(target dn.DN, value string) string {
				return fmt.Sprintf(`{"dn":%q,"type":"modify","mods":[{"op":"replace","name":"displayName","values":[{"text":%q}]}]}`,
					target.String(), value)
			},
			holds: func(t *testing.T, sess directory.Session, target dn.DN) string {
				e, err := sess.Read(ctx(t), target, []string{"displayName"})
				if err != nil {
					t.Fatalf("reading %s: %v", target, err)
				}
				return strings.Join(e.GetStrings("displayName"), "|")
			},
		},
		{
			name: "delete the entry",
			change: func(target dn.DN, _ string) string {
				return fmt.Sprintf(`{"dn":%q,"type":"delete"}`, target.String())
			},
			holds: func(t *testing.T, sess directory.Session, target dn.DN) string {
				if _, err := sess.Read(ctx(t), target, nil); err == nil {
					return "still there"
				}
				return ""
			},
		},
	}

	eachServer(t, func(t *testing.T, s server, sess directory.Session) {
		base := concBase(t, sess)
		first, firstBase := alder(t, s)
		second, secondBase := alder(t, s)

		for ci, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				for round := range rounds {
					target := concPerson(t, sess, base, fmt.Sprintf("race-%d-%d", ci, round))
					values := [2]string{fmt.Sprintf("first-%d", round), fmt.Sprintf("second-%d", round)}
					clients := [2]*http.Client{first, second}
					bases := [2]string{firstBase, secondBase}

					// Both plans are made before either apply starts, so
					// both are made from the same state.
					var bodies [2]string
					for i := range 2 {
						res := post(t, clients[i], bases[i]+"/plan", planRequest(false, tc.change(target, values[i])))
						if res.status != http.StatusOK {
							t.Fatalf("planning: status %d\n%s", res.status, res.body)
						}
						item := decodeInto[api.Plan](t, res).Items[0]
						if item.Record == nil || item.Baseline == nil {
							t.Fatalf("the plan returned nothing to apply: %+v", item)
						}
						rec := *item.Record
						rec.Baseline = item.Baseline
						bodies[i] = mustMarshal(t, rec)
					}

					var results [2]httpResult
					var start, done sync.WaitGroup
					start.Add(1)
					for i := range 2 {
						done.Add(1)
						go func() {
							defer done.Done()
							start.Wait()
							results[i] = postNoFatal(clients[i], bases[i]+"/changes/apply", bodies[i])
						}()
					}
					start.Done()
					done.Wait()

					winner := -1
					for i, res := range results {
						switch res.status {
						case http.StatusOK:
							if winner >= 0 {
								t.Fatalf("round %d: both applies succeeded -- a lost update\nfirst: %s\nsecond: %s",
									round, results[0].body, results[1].body)
							}
							winner = i
						case http.StatusConflict:
							body := decodeInto[api.Error](t, res)
							if body.Cause == nil || *body.Cause != api.ErrorCausePlanStale {
								t.Fatalf("round %d: the loser was refused, but not as stale: %s", round, res.body)
							}
						default:
							t.Fatalf("round %d: apply %d answered %d\n%s", round, i+1, res.status, res.body)
						}
					}
					if winner < 0 {
						t.Fatalf("round %d: neither apply succeeded\nfirst: %s\nsecond: %s",
							round, results[0].body, results[1].body)
					}
					want := values[winner]
					if tc.name == "delete the entry" {
						want = ""
					}
					if got := tc.holds(t, sess, target); got != want {
						t.Fatalf("round %d: the directory holds %q, want the winner's %q", round, got, want)
					}
				}
			})
		}
	})
}

// The mechanism underneath, without the timing: a guard computed from a read,
// a change made by somebody else after it, and the guarded write refused by the
// directory itself, with the other change left standing. Which form the guard
// takes is the server's capability, read here as Alder reads it.
func TestAGuardedWriteIsRefusedByTheDirectoryWhenTheEntryMoved(t *testing.T) {
	cases := []struct {
		name   string
		record func(target dn.DN) directory.ChangeRecord
		// selfChecking says the case is one the self-checking form covers.
		selfChecking bool
	}{
		{"replace", func(target dn.DN) directory.ChangeRecord {
			return directory.ChangeRecord{DN: target, Type: directory.ChangeModify,
				Mods: []directory.Mod{{Op: directory.ModReplace, Name: "title", Values: bs("Mine")}}}
		}, true},
		{"remove an attribute", func(target dn.DN) directory.ChangeRecord {
			return directory.ChangeRecord{DN: target, Type: directory.ChangeModify,
				Mods: []directory.Mod{{Op: directory.ModDelete, Name: "title"}}}
		}, true},
		{"delete", func(target dn.DN) directory.ChangeRecord {
			return directory.ChangeRecord{DN: target, Type: directory.ChangeDelete}
		}, false},
	}
	eachServer(t, func(t *testing.T, s server, sess directory.Session) {
		base := concBase(t, sess)
		sch, err := sess.Schema(ctx(t))
		if err != nil {
			t.Fatalf("reading the schema: %v", err)
		}
		asserting := sess.Capabilities().Assertion
		for i, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				if !asserting && !tc.selfChecking {
					t.Skip("without the Assertion control only a modify can carry its condition; " +
						"the refusal comes from the directory's own noSuchObject once the entry is gone")
				}
				target := concPerson(t, sess, base, fmt.Sprintf("guard-%d", i))
				record := tc.record(target)
				live, err := sess.Read(ctx(t), target, []string{"title", plan.ChangeVersionAttribute})
				if err != nil {
					t.Fatalf("reading %s: %v", target, err)
				}
				g := plan.GuardFor(record, live, sch, asserting)
				if !g.Guarded() {
					t.Fatalf("no guard for %s on a server whose Assertion capability is %t", tc.name, asserting)
				}

				// Somebody else, in between.
				if err := sess.Apply(ctx(t), directory.ChangeRecord{DN: target, Type: directory.ChangeModify,
					Mods: []directory.Mod{{Op: directory.ModReplace, Name: "title", Values: bs("Theirs")}}}); err != nil {
					t.Fatalf("the other administrator's change: %v", err)
				}

				var applyErr error
				if g.Assertion != "" {
					applyErr = sess.(directory.AssertingApplier).ApplyAsserting(ctx(t), g.Record, g.Assertion)
				} else {
					applyErr = sess.Apply(ctx(t), g.Record)
				}
				var ldapErr *ldapdriver.Error
				if !errors.As(applyErr, &ldapErr) {
					t.Fatalf("the guarded write was not refused by the directory: %v", applyErr)
				}
				want := uint16(16) // noSuchAttribute: a value it named has gone
				if g.Assertion != "" {
					want = 122 // assertionFailed
				}
				if ldapErr.Code != want {
					t.Errorf("refused with %d (%v), want %d", ldapErr.Code, applyErr, want)
				}
				e, err := sess.Read(ctx(t), target, []string{"title"})
				if err != nil {
					t.Fatalf("the entry is gone after a refused write: %v", err)
				}
				if got := e.GetStrings("title"); len(got) != 1 || got[0] != "Theirs" {
					t.Errorf("title = %v, want the other administrator's change left standing", got)
				}
			})
		}
	})
}

// And the guard does not get in the way of a write nobody raced: the guarded
// form applies, with exactly the reviewed effect.
func TestAGuardedWriteAppliesWhenNothingMoved(t *testing.T) {
	eachServer(t, func(t *testing.T, s server, sess directory.Session) {
		base := concBase(t, sess)
		sch, err := sess.Schema(ctx(t))
		if err != nil {
			t.Fatalf("reading the schema: %v", err)
		}
		target := concPerson(t, sess, base, "guard-quiet")
		record := directory.ChangeRecord{DN: target, Type: directory.ChangeModify, Mods: []directory.Mod{
			{Op: directory.ModReplace, Name: "title", Values: bs("Lead")},
			{Op: directory.ModDelete, Name: "displayName"},
		}}
		live, err := sess.Read(ctx(t), target, []string{"title", "displayName", plan.ChangeVersionAttribute})
		if err != nil {
			t.Fatalf("reading %s: %v", target, err)
		}
		g := plan.GuardFor(record, live, sch, sess.Capabilities().Assertion)
		if g.Assertion != "" {
			err = sess.(directory.AssertingApplier).ApplyAsserting(ctx(t), g.Record, g.Assertion)
		} else {
			err = sess.Apply(ctx(t), g.Record)
		}
		if err != nil {
			t.Fatalf("the guarded write (%+v) was refused with nothing in its way: %v", g, err)
		}
		e, err := sess.Read(ctx(t), target, []string{"title", "displayName"})
		if err != nil {
			t.Fatalf("reading %s: %v", target, err)
		}
		if got := e.GetStrings("title"); len(got) != 1 || got[0] != "Lead" {
			t.Errorf("title = %v, want [Lead]", got)
		}
		if got := e.Get("displayName"); len(got) != 0 {
			t.Errorf("displayName = %q, want it removed", got)
		}
	})
}

func mustMarshal(t *testing.T, v any) string {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("encoding: %v", err)
	}
	return string(raw)
}

// postNoFatal is post for a goroutine, which may not call t.Fatal.
func postNoFatal(client *http.Client, url, body string) httpResult {
	req, err := http.NewRequestWithContext(context.Background(), http.MethodPost, url, strings.NewReader(body))
	if err != nil {
		return httpResult{status: -1, body: err.Error()}
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := client.Do(req)
	if err != nil {
		return httpResult{status: -1, body: err.Error()}
	}
	defer func() { _ = res.Body.Close() }()
	raw, err := io.ReadAll(res.Body)
	if err != nil {
		return httpResult{status: -1, body: err.Error()}
	}
	return httpResult{status: res.StatusCode, body: string(raw)}
}
