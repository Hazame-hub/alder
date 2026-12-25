package policy

import (
	"context"
	"strings"

	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/dn"
	"github.com/hazame-hub/alder/internal/schema"
)

// Locking an account: the counterpart of the unlock.
//
// An administrator disabling an account -- somebody has left, a service
// credential leaked -- is an administrator action on the directory, not
// end-user self-service, so it is in scope where a password reset portal is
// not. It is derived here, beside the unlock, for the same reason: one code
// path builds what gets sent, and the LDIF the operator confirms is rendered
// from this record.
//
// Which attribute is decided by the schema the server publishes, not by a
// vendor name: a server that defines nsAccountLock refuses every bind of an
// entry that holds it TRUE; a server that defines pwdAccountLockedTime has the
// password policy overlay loaded, and 000001010000Z is that overlay's
// "locked until an administrator clears it".
//
// The second is not unconditional, and that was measured on the harness rather
// than read: the overlay ignores pwdAccountLockedTime on an account no policy
// applies to, and on one whose policy has pwdLockout FALSE -- the bind
// succeeds with the attribute in place. Offering the change there would write
// a lock that locks nothing, and the badge would then tell the operator the
// account was locked. So it is offered only where the policy in force is known
// and says pwdLockout TRUE, and otherwise the report says why not.

// lockedForever is the ppolicy value for a lock with no automatic release.
const lockedForever = "000001010000Z"

// Lock is the change that would lock an account that is not locked.
type Lock struct {
	// Attributes are the ones the change sets.
	Attributes []string
	// Why is the sentence for the button.
	Why string
	// Record is the change itself.
	Record directory.ChangeRecord
}

// schemaReader is a session that can say what its server's schema defines.
// Optional, so a reader that cannot answer gets no lock rather than a guess.
type schemaReader interface {
	Schema(ctx context.Context) (*schema.Schema, error)
}

// lockFor derives the change that would lock this account, or the reason
// there is none. Both empty when the account is already locked: the unlock is
// the answer then.
func lockFor(ctx context.Context, r Reader, target dn.DN, report *Report) (*Lock, string) {
	if report.State == nil || report.State.Locked {
		return nil, ""
	}
	sr, ok := r.(schemaReader)
	if !ok {
		return nil, "Alder cannot read this server's schema here, so it cannot tell which attribute would lock the account"
	}
	sch, err := sr.Schema(ctx)
	if err != nil || sch == nil {
		return nil, "the server's schema could not be read, so Alder cannot tell which attribute would lock the account"
	}
	return lockFromSchema(target, sch, report.Policy)
}

// lockFromSchema is the decision itself, apart from the reading.
func lockFromSchema(target dn.DN, sch *schema.Schema, policy *Policy) (*Lock, string) {
	if at := sch.AttributeType("nsAccountLock"); at != nil {
		name := attributeName(at, "nsAccountLock")
		return &Lock{
			Attributes: []string{name},
			Why:        "sets the administrative lock; the server refuses every bind as this account until it is removed",
			Record: directory.ChangeRecord{DN: target, Type: directory.ChangeModify, Mods: []directory.Mod{{
				Op: directory.ModReplace, Name: name, Values: [][]byte{[]byte("TRUE")},
			}}},
		}, ""
	}

	at := sch.AttributeType("pwdAccountLockedTime")
	if at == nil {
		return nil, "this server's schema defines neither nsAccountLock nor pwdAccountLockedTime -- " +
			"on OpenLDAP that means the password policy overlay (ppolicy) is not loaded -- " +
			"so there is no attribute that would make the server refuse a bind"
	}
	if sch.EffectiveNoUserModification(at) {
		return nil, "this server declares pwdAccountLockedTime NO-USER-MODIFICATION, so it cannot be set by a write"
	}
	switch {
	case policy == nil || policy.Source == SourceNone:
		return nil, "the password policy overlay enforces pwdAccountLockedTime only on an account a policy applies to, " +
			"and Alder found none for this one: the entry names no pwdPolicySubentry and the overlay has no default " +
			"(olcPPolicyDefault). A lock written now would not stop a bind"
	case len(policy.Settings) == 0:
		return nil, "the policy in force on this account could not be read, so whether the overlay would enforce " +
			"a lock (pwdLockout) is unknown"
	}
	lockout := false
	for _, s := range policy.Settings {
		if strings.EqualFold(s.Key, "pwdlockout") && len(s.Values) > 0 {
			lockout = strings.EqualFold(strings.TrimSpace(s.Values[0]), "true")
		}
	}
	if !lockout {
		return nil, "the policy in force on this account does not set pwdLockout TRUE, and under such a policy the " +
			"overlay ignores pwdAccountLockedTime -- a lock written now would not stop a bind"
	}
	name := attributeName(at, "pwdAccountLockedTime")
	return &Lock{
		Attributes: []string{name},
		Why: "sets the password policy overlay's permanent lock, a lock time with no automatic release; " +
			"every bind as this account is refused until an administrator removes it",
		Record: directory.ChangeRecord{DN: target, Type: directory.ChangeModify, Mods: []directory.Mod{{
			Op: directory.ModReplace, Name: name, Values: [][]byte{[]byte(lockedForever)},
		}}},
	}, ""
}

// attributeName is the attribute as the schema spells it, so the preview says
// what the viewer says.
func attributeName(at *schema.AttributeType, fallback string) string {
	for _, n := range at.Names {
		if strings.EqualFold(n, fallback) {
			return n
		}
	}
	return fallback
}
