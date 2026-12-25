package policy

import (
	"strings"
	"testing"

	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/dn"
	"github.com/hazame-hub/alder/internal/schema"
)

// Which change locks which server, without a directory. The decision is read
// from the schema the server publishes and, for the ppolicy overlay, from the
// policy in force -- because the overlay ignores pwdAccountLockedTime where no
// policy with pwdLockout TRUE applies, which was measured on the harness.

const (
	nsAccountLockDef = "( 2.16.840.1.113730.3.1.610 NAME 'nsAccountLock' SYNTAX 1.3.6.1.4.1.1466.115.121.1.15 USAGE directoryOperation )"
	pwdLockedDef     = "( 1.3.6.1.4.1.42.2.27.8.1.17 NAME 'pwdAccountLockedTime' EQUALITY generalizedTimeMatch SYNTAX 1.3.6.1.4.1.1466.115.121.1.24 SINGLE-VALUE USAGE directoryOperation )"
)

func schemaWith(defs ...string) *schema.Schema {
	return schema.Load("cn=schema", map[string][]string{"attributeTypes": defs})
}

func TestTheLockFollowsWhatTheSchemaDefines(t *testing.T) {
	target := dn.MustParse("uid=a,ou=people,dc=alder,dc=test")
	strict := &Policy{Source: SourceEntry, DN: "cn=strict", Settings: []Setting{{Key: "pwdlockout", Values: []string{"TRUE"}}}}
	lax := &Policy{Source: SourceDefault, Settings: []Setting{{Key: "pwdlockout", Values: []string{"FALSE"}}}}

	cases := []struct {
		name    string
		sch     *schema.Schema
		policy  *Policy
		attr    string
		value   string
		refusal string
	}{
		{name: "nsAccountLock", sch: schemaWith(nsAccountLockDef), attr: "nsAccountLock", value: "TRUE"},
		{name: "ppolicy with lockout", sch: schemaWith(pwdLockedDef), policy: strict, attr: "pwdAccountLockedTime", value: "000001010000Z"},
		{name: "ppolicy, no policy", sch: schemaWith(pwdLockedDef), policy: &Policy{Source: SourceNone}, refusal: "olcPPolicyDefault"},
		{name: "ppolicy, nil policy", sch: schemaWith(pwdLockedDef), refusal: "applies to"},
		{name: "ppolicy, unreadable", sch: schemaWith(pwdLockedDef), policy: &Policy{Source: SourceEntry, DN: "cn=x"}, refusal: "could not be read"},
		{name: "ppolicy, lockout off", sch: schemaWith(pwdLockedDef), policy: lax, refusal: "pwdLockout TRUE"},
		{name: "neither", sch: schemaWith(), refusal: "ppolicy"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			lock, why := lockFromSchema(target, c.sch, c.policy)
			if c.refusal != "" {
				if lock != nil {
					t.Fatalf("offered %+v; want a refusal", lock)
				}
				if !strings.Contains(why, c.refusal) {
					t.Errorf("the refusal %q does not mention %q", why, c.refusal)
				}
				return
			}
			if lock == nil {
				t.Fatalf("no lock: %s", why)
			}
			if lock.Record.Type != directory.ChangeModify || len(lock.Record.Mods) != 1 {
				t.Fatalf("not a single modify: %+v", lock.Record)
			}
			mod := lock.Record.Mods[0]
			if mod.Op != directory.ModReplace || mod.Name != c.attr || string(mod.Values[0]) != c.value {
				t.Errorf("got %v %s: %q; want replace %s: %q", mod.Op, mod.Name, mod.Values, c.attr, c.value)
			}
			if len(lock.Attributes) != 1 || lock.Attributes[0] != c.attr || lock.Why == "" {
				t.Errorf("does not say what it sets: %+v", lock)
			}
		})
	}
}

func TestALockedAccountIsOfferedNoLock(t *testing.T) {
	report := &Report{State: &State{Locked: true}}
	if lock, why := lockFor(t.Context(), nil, dn.MustParse("uid=a,dc=t"), report); lock != nil || why != "" {
		t.Errorf("a locked account was offered %+v / %q", lock, why)
	}
}
