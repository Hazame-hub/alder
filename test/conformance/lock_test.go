//go:build conformance

package conformance

import (
	"testing"

	"github.com/hazame-hub/alder/internal/api"
	"github.com/hazame-hub/alder/internal/directory"
)

// Locking an account, the counterpart of the unlock, against both servers.
//
// The report offers the change only where the server would enforce it, so
// this case asks the only question that matters: after the offered change is
// applied through the ordinary plan and apply, does a bind as that account
// fail -- and after the report's own unlock, does it work again.

const lockOU = "ou=fix2-account," + suffix

func TestAnAccountCanBeLockedFromTheReportAndUnlockedAgain(t *testing.T) {
	eachServer(t, func(t *testing.T, s server, sess directory.Session) {
		client, base := alderSession(t, s, false)
		target := "uid=lock-me," + lockOU
		const password = "Lock-me-0n-both-servers"

		deleteQuietly(t, sess, target, lockOU)
		t.Cleanup(func() { deleteQuietly(t, sess, target, lockOU) })
		mustApply(t, sess, directory.ChangeRecord{DN: mustDN(t, lockOU), Type: directory.ChangeAdd, Attrs: []directory.Attribute{
			{Name: "objectClass", Values: [][]byte{[]byte("top"), []byte("organizationalUnit")}},
			{Name: "ou", Values: [][]byte{[]byte("fix2-account")}},
		}})
		mustApply(t, sess, person(t, target, "lock-me", [2]string{"userPassword", password}))

		if s.lockPolicy != "" {
			// With no policy in force, a lock would not stop a bind, so the
			// report must decline and say why rather than offer one.
			before := policyOf(t, client, base, target)
			if before.Lock != nil {
				t.Fatalf("%s: offered a lock the server would not enforce: %s", s.name, mustEncode(t, before.Lock))
			}
			if before.LockUnavailable == nil || *before.LockUnavailable == "" {
				t.Errorf("%s: no lock offered and no reason given", s.name)
			}
			mustApply(t, sess, directory.ChangeRecord{DN: mustDN(t, target), Type: directory.ChangeModify,
				Mods: []directory.Mod{{Op: directory.ModReplace, Name: "pwdPolicySubentry", Values: [][]byte{[]byte(s.lockPolicy)}}}})
		}
		if err := bindAs(t, s, target, password); err != nil {
			t.Fatalf("%s: the new account cannot bind before it is locked: %v", s.name, err)
		}

		report := policyOf(t, client, base, target)
		if report.State.Locked || report.Unlock != nil {
			t.Fatalf("%s: a fresh account reads as locked: %s", s.name, mustEncode(t, report))
		}
		if report.Lock == nil {
			t.Fatalf("%s: no lock offered: %s", s.name, mustEncode(t, report))
		}
		if len(report.Lock.Attributes) != 1 || report.Lock.Attributes[0] != s.lockAttr {
			t.Errorf("%s: the lock sets %v; this server locks with %s", s.name, report.Lock.Attributes, s.lockAttr)
		}
		if report.Lock.Change.Type != api.ChangeRequestTypeModify {
			t.Errorf("%s: the lock is a %s, not a modify", s.name, report.Lock.Change.Type)
		}

		planAndApplyChanges(t, client, base, []api.ChangeRequest{report.Lock.Change})
		if err := bindAs(t, s, target, password); err == nil {
			t.Fatalf("%s: the lock was applied and the account still binds", s.name)
		}
		locked := policyOf(t, client, base, target)
		if !locked.State.Locked || locked.Unlock == nil || locked.Lock != nil {
			t.Fatalf("%s: after the lock the report reads %s", s.name, mustEncode(t, locked))
		}

		planAndApplyChanges(t, client, base, []api.ChangeRequest{locked.Unlock.Change})
		if err := bindAs(t, s, target, password); err != nil {
			t.Errorf("%s: unlocked and the account still cannot bind: %v", s.name, err)
		}
		t.Logf("%s: locked with %v, bind refused, unlocked, bind works", s.name, report.Lock.Attributes)
	})
}
