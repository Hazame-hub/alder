package api

import (
	"context"
	"errors"

	"github.com/go-ldap/ldap/v3"

	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/directory/ldapdriver"
	"github.com/hazame-hub/alder/internal/plan"
	"github.com/hazame-hub/alder/internal/session"
)

// Writing a verified change so that the check still holds when it lands.
//
// checkPlannedChanges reads each entry and checks its baseline; the write
// follows. Two administrators applying plans made from the same state both
// passed the check and both wrote, the second silently replacing the first.
// The guard computed during the check (plan.GuardFor) hands the condition to
// the directory, which evaluates it in the same operation as the write, and a
// write the directory refuses because the entry moved is reported as the stale
// plan it is -- 409, conflict, cause plan_stale -- never as a directory error
// and never as applied.

// applyVerified sends a change with the guard its check produced. A change
// with no check behind it -- no baseline, or one whose entry an earlier change
// in the same run has already changed -- is sent as it is.
func applyVerified(ctx context.Context, conn directory.Session, record directory.ChangeRecord, v *verifiedRead) error {
	if v == nil || !v.guard.Guarded() {
		return conn.Apply(ctx, record)
	}
	if v.guard.Assertion != "" {
		if asserting, ok := conn.(directory.AssertingApplier); ok {
			return asserting.ApplyAsserting(ctx, v.guard.Record, v.guard.Assertion)
		}
		return conn.Apply(ctx, record)
	}
	if v.guard.Precheck != nil {
		// The no-op modify first. Refused because a value it names is gone
		// or the entry is, it is the stale write the delete would have been,
		// and the delete is not sent. Refused for any other reason -- this
		// bind may delete the entry and not modify it -- it proves nothing
		// either way, and the delete goes as it went before.
		if err := conn.Apply(ctx, *v.guard.Precheck); err != nil && movedUnderneath(err) {
			return err
		}
	}
	return conn.Apply(ctx, v.guard.Record)
}

// movedUnderneath reports the refusals a precheck meets when the entry moved
// after its check: a value it deletes is no longer there, or the entry is not.
func movedUnderneath(err error) bool {
	var ldapErr *ldapdriver.Error
	if !errors.As(err, &ldapErr) || ldapErr.IsClientSide() {
		return false
	}
	return ldapErr.Code == ldap.LDAPResultNoSuchAttribute || ldapErr.Code == ldap.LDAPResultNoSuchObject
}

// staleAtWrite reports whether the directory refused a guarded change because
// the entry no longer holds what its baseline was checked against.
//
// An assertion that fails says so by itself: it named the entry's change
// sequence number at the check, and only a change since moves it. The other
// refusals a moved entry produces -- a value to delete no longer there
// (noSuchAttribute), a value to add already there, the entry gone (noSuchObject)
// or one now in the way of an add -- are also what a change that was never
// going to work produces, so for those the baseline is checked again, and only
// a baseline that no longer verifies makes the refusal stale. Anything else is
// the directory's own answer and is reported as one.
func (s *Server) staleAtWrite(
	ctx context.Context,
	sess *session.Session,
	req ChangeRequest,
	record directory.ChangeRecord,
	v *verifiedRead,
	err error,
) bool {
	if v == nil || req.Baseline == nil || *req.Baseline == "" {
		return false
	}
	var ldapErr *ldapdriver.Error
	if !errors.As(err, &ldapErr) || ldapErr.IsClientSide() {
		return false
	}
	switch ldapErr.Code {
	case ldap.LDAPResultAssertionFailed:
		return v.guard.Assertion != ""
	case ldap.LDAPResultNoSuchAttribute, ldap.LDAPResultAttributeOrValueExists,
		ldap.LDAPResultNoSuchObject, ldap.LDAPResultEntryAlreadyExists:
	default:
		return false
	}
	expect, convErr := changeExpectation(req)
	if convErr != nil {
		return false
	}
	sch, _ := sess.Conn.Schema(ctx)
	_, _, verifyErr := s.planner.ForSession(sessionScope(sess)).VerifyRead(ctx, planReader{sess.Conn}, sch,
		record, plan.Baseline(*req.Baseline), expect, nil)
	return plan.IsStale(verifyErr)
}
