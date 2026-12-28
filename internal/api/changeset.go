package api

import (
	"errors"
	"fmt"
	"strings"

	"github.com/go-ldap/ldap/v3"
	"github.com/gofiber/fiber/v2"

	"github.com/hazame-hub/alder/internal/ansible"
	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/directory/ldapdriver"
	"github.com/hazame-hub/alder/internal/dn"
)

// A changeset is an ordered list of changes reviewed and applied together.
//
// It is the feature the product positioning actually rests on. Applying changes
// one at a time gives one LDIF snippet per click; real directory work is twenty
// related changes that a person wants to read as one document and hand to
// someone else as one playbook.
//
// Alder holds none of it. The list arrives with each request, is rendered or
// applied, and is forgotten. That keeps v1 stateless -- there is no per-session
// basket on the server to expire, leak between tabs, or need cleaning up -- at
// the cost of the browser losing its staged work on a refresh, which the UI
// says plainly rather than pretending otherwise.

// PreviewChangeset renders several changes as one document.
func (s *Server) PreviewChangeset(c *fiber.Ctx) error {
	sess := s.require(c)
	if sess == nil {
		return nil
	}
	var body ChangesetRequest
	if err := c.BodyParser(&body); err != nil {
		return badRequest(c, "The request body is not valid JSON.", err.Error())
	}
	if !changesetSizeOK(c, body.Changes) {
		return nil
	}

	records, err := changeRecords(body.Changes)
	if err != nil {
		return badRequest(c, "The changeset contains a change that is not usable.", err.Error())
	}

	ctx, cancel := reqCtx(c)
	defer cancel()
	sch, _ := sess.Conn.Schema(ctx)

	out := ChangesetPreview{Changes: make([]ChangePreview, 0, len(records))}
	var tasks []string
	for i, record := range records {
		preview, prevErr := s.renderPreview(record, sch, sess.Conn.Capabilities())
		if prevErr != nil {
			return badRequest(c, fmt.Sprintf("Change %d cannot be rendered.", i+1), prevErr.Error())
		}
		out.Changes = append(out.Changes, preview)
		tasks = append(tasks, preview.Ansible)
	}

	out.Ldif = changesetLDIF(records)
	out.AnsiblePlaybook = ptr(ldifJoinPlaybook(tasks))
	if warnings := changesetWarnings(records); len(warnings) > 0 {
		out.Warnings = ptr(warnings)
	}
	return c.JSON(out)
}

// ApplyChangeset applies each change in order, stopping at the first failure.
func (s *Server) ApplyChangeset(c *fiber.Ctx) error {
	sess := s.requireWritable(c)
	if sess == nil {
		return nil
	}
	var body ChangesetRequest
	if err := c.BodyParser(&body); err != nil {
		return badRequest(c, "The request body is not valid JSON.", err.Error())
	}
	if !changesetSizeOK(c, body.Changes) {
		return nil
	}

	records, err := changeRecords(body.Changes)
	if err != nil {
		return badRequest(c, "The changeset contains a change that is not usable.", err.Error())
	}

	ctx, cancel := reqCtx(c)
	defer cancel()

	// Every baseline first, before the first change runs. Discovering at change
	// twelve that the directory has moved would leave eleven applied against
	// assumptions nobody rechecked -- and this is knowable in advance, which is
	// the same reason changeRecords validates the whole set up front.
	var recorder *recoveryRecorder
	if body.Recovery != nil && *body.Recovery {
		recorder = newRecoveryRecorder(ctx, sess.Conn)
	}
	refusal, status, reads, verifyErr := s.checkPlannedChanges(ctx, sess, body.Changes, records, recorder.readAttributes)
	if verifyErr != nil {
		return s.fail(c, verifyErr)
	}
	if refusal != nil {
		s.logger.InfoContext(c.UserContext(), "changeset refused before anything ran",
			"reason", string(refusal.Error), "changes", len(records),
			"affected", len(*refusal.Affected))
		return c.Status(status).JSON(refusal)
	}
	// A planned delete binds its entry, not its children: a child added
	// since the plan would stop the set at its container, after the leaves
	// below it were gone. Checked here, before anything runs, like a baseline.
	moved, watch, movedErr := containersMoved(ctx, sess.Conn, records, reads)
	if movedErr != nil {
		return s.fail(c, movedErr)
	}
	if len(moved) > 0 {
		refusal := staleRefusal(moved)
		refusal.Detail = ptr(fmt.Sprintf("%s this set deletes now %s children it does not delete, "+
			"added after the plan, starting with change %d (%s). Deleting the rest would leave the "+
			"subtree half gone. Plan again to see what these changes would do now.",
			plural(len(moved), "entry", "entries"), pick(len(moved) == 1, "has", "have"),
			moved[0].Index+1, moved[0].Dn))
		s.logger.InfoContext(c.UserContext(), "changeset refused before anything ran",
			"reason", "children_added", "changes", len(records), "affected", len(moved))
		return c.Status(fiber.StatusConflict).JSON(refusal)
	}

	result := ChangesetResult{Outcomes: make([]ChangesetOutcome, 0, len(records))}
	failed := -1
	// The entries changes in this run have already written. A later change to
	// one of them was checked against the entry before the run, so its guard
	// names a state the run itself has since moved on from; it is sent
	// unguarded, covered by the check alone, rather than refused by its own
	// set.
	written := map[string]bool{}

	for i, record := range records {
		// Everything after a failure is reported as not applied rather than
		// omitted. A caller fixing the broken change needs to know what is left,
		// and a shorter list than they submitted invites re-running the lot.
		if failed >= 0 {
			// Named, not just counted. The panel is meant to be checked against
			// the list the user submitted, and a row saying only "not attempted"
			// cannot be. An outcome that is neither applied nor carrying an
			// error is what "not attempted" means on the wire.
			result.Outcomes = append(result.Outcomes, ChangesetOutcome{
				Index:   i,
				Dn:      record.DN.String(),
				Applied: false,
				State:   ptr(ChangesetOutcomeStateNotAttempted),
				Summary: ptr(record.Summary()),
			})
			continue
		}

		// The state recovery is derived from is read before the change runs,
		// never after: an entry read once the change has been applied describes
		// the change, not what it replaced.
		// A subtree the set is deleting is looked at again as the run goes:
		// a child added from elsewhere since the check before the run stops
		// the set here, before it deletes more of the subtree.
		appeared, watchErr := watch.before(ctx, sess.Conn, i, record)
		if watchErr != nil {
			s.logger.WarnContext(c.UserContext(), "changeset could not re-check a container it deletes",
				"error", watchErr.Error(), "at", i)
		}
		if appeared != nil {
			if result.AppliedCount == 0 {
				s.logger.InfoContext(c.UserContext(), "changeset refused at its first write: a container gained a child",
					"changes", len(records))
				return c.Status(fiber.StatusConflict).JSON(appearedRefusal(i, record, appeared))
			}
			failed = i
			result.Outcomes = append(result.Outcomes, ChangesetOutcome{
				Index:   i,
				Dn:      record.DN.String(),
				Applied: false,
				State:   ptr(ChangesetOutcomeStateFailed),
				Summary: ptr(record.Summary()),
				Error:   ptr(appearedOutcome(i, record, appeared)),
			})
			continue
		}

		pre := recorder.before(ctx, record, reads[i])
		verified := reads[i]
		if writtenAbove(written, record.DN) {
			verified = nil
		}
		if applyErr := applyVerified(ctx, sess.Conn, record, verified); applyErr != nil {
			stale := !errors.Is(applyErr, directory.ErrWriteOutcomeUnknown) &&
				s.staleAtWrite(ctx, sess, body.Changes[i], record, verified, applyErr)
			// The race the looks did not catch: the container's delete met a
			// child that arrived after the last one. Said as what it is.
			if !stale && record.Type == directory.ChangeDelete && isNotAllowedOnNonLeaf(applyErr) {
				if got := watch.appearedBelow(ctx, sess.Conn, record.DN); got != nil && reads[i] != nil {
					if result.AppliedCount == 0 {
						return c.Status(fiber.StatusConflict).JSON(appearedRefusal(i, record, got))
					}
					failed = i
					result.Outcomes = append(result.Outcomes, ChangesetOutcome{
						Index:   i,
						Dn:      record.DN.String(),
						Applied: false,
						State:   ptr(ChangesetOutcomeStateFailed),
						Summary: ptr(record.Summary()),
						Error:   ptr(appearedOutcome(i, record, got)),
					})
					continue
				}
			}
			if stale && i == 0 {
				// Nothing has run, so this is the answer the check before the
				// first change gives, and a client handles it the same way.
				s.logger.InfoContext(c.UserContext(), "changeset refused at its first write: the entry moved after its check",
					"changes", len(records))
				return c.Status(fiber.StatusConflict).JSON(
					staleRefusal([]ErrorAffected{{Index: 0, Dn: record.DN.String()}}))
			}
			failed = i
			// "failed" is a claim, and there is one case where Alder cannot
			// support it: the connection died with the change in flight, so
			// the directory may hold it. Reporting that as a failure is how
			// somebody comes to apply a change twice.
			state := ChangesetOutcomeStateFailed
			if errors.Is(applyErr, directory.ErrWriteOutcomeUnknown) {
				state = ChangesetOutcomeStateUnknown
			}
			outcomeErr := errorBody(applyErr, record, sess.Conn.Capabilities())
			if stale {
				// Not staleRefusal: its "nothing was applied" is false here,
				// because the changes before this one were.
				outcomeErr = Error{
					Error: ErrorErrorConflict,
					Cause: ptr(ErrorCausePlanStale),
					Message: "This entry was changed by somebody else after Alder checked it, " +
						"so this change was not applied.",
					Detail: ptr(fmt.Sprintf("The directory refused change %d (%s) in the same operation "+
						"as the write. The changes before it were applied. Plan again to see what this "+
						"one and the rest would do now.", i+1, record.DN)),
					Affected: &[]ErrorAffected{{Index: i, Dn: record.DN.String()}},
				}
			}
			result.Outcomes = append(result.Outcomes, ChangesetOutcome{
				Index:   i,
				Dn:      record.DN.String(),
				Applied: false,
				State:   ptr(state),
				Summary: ptr(record.Summary()),
				Error:   ptr(outcomeErr),
			})
			continue
		}
		written[foldDN(record.DN)] = true
		if target, err := record.Target(); err == nil {
			written[foldDN(target)] = true
		}
		recorder.after(ctx, i, record, pre)
		result.Outcomes = append(result.Outcomes, ChangesetOutcome{
			Index:   i,
			Dn:      record.DN.String(),
			Applied: true,
			State:   ptr(ChangesetOutcomeStateApplied),
			Summary: ptr(record.Summary()),
		})
		result.AppliedCount++
	}

	// Only what ran. On a run that stopped, the failed change and everything
	// after it are not in the bundle, because none of them changed anything.
	if result.AppliedCount > 0 {
		result.Recovery = recorder.bundle(s.logger)
	}
	if failed >= 0 {
		result.FailedIndex = ptr(failed)
		// The log says what the response says. An operator reading "stopped
		// at a failure" in the server's own log, while the UI says the change
		// may already have been applied, is told the same lie the UI was
		// changed to stop telling.
		// One outcome per record, in order, so the stopping one is at its
		// own index -- not last: the changes after it follow as not attempted.
		if stopped := result.Outcomes[failed]; stopped.State != nil &&
			*stopped.State == ChangesetOutcomeStateUnknown {
			s.logger.WarnContext(c.UserContext(), "changeset stopped at a change whose outcome is unknown",
				"applied", result.AppliedCount, "unknown_at", failed, "total", len(records))
		} else {
			s.logger.WarnContext(c.UserContext(), "changeset stopped at a failure",
				"applied", result.AppliedCount, "failed_at", failed, "total", len(records))
		}
	} else {
		s.logger.InfoContext(c.UserContext(), "changeset applied", "changes", result.AppliedCount)
	}
	// A partial run is an outcome, not a transport error. The body says where it
	// stopped; a non-200 would push callers towards retrying the whole set.
	return c.JSON(result)
}

// changeRecords converts and validates every change before any of them run.
//
// Validating the whole set first means a changeset with a malformed change at
// position twelve does not apply the first eleven and then stop. It cannot make
// the run atomic -- nothing can, LDAP has no transaction across entries -- but
// it removes the failures that were knowable in advance.
// MaxChangesetChanges is the bound api/openapi.yaml declares on a changeset.
//
// It is not a style preference. Both handlers render the whole set in one
// request — the combined LDIF document, the Ansible playbook, a preview per
// record — and the apply path walks it as a single unit of work. The number
// lives here as well as in the spec because the spec's maxItems is a
// description of the API and nothing validates a request against it.
const MaxChangesetChanges = 2000

// changesetSizeOK enforces the bound, writing the refusal and returning false
// when the set is unusable.
//
// The bound was unenforced until now, and held only by accident: the only way
// into the basket was one confirmation dialog at a time, so nobody could reach
// five hundred by clicking. Anything that stages in bulk removes that accident
// — an imported document is bounded at eight megabytes, which is tens of
// thousands of records, and the changeset view previews automatically on any
// non-empty basket rather than on a button press.
//
// It returns a bool rather than an error, which reads as the clumsier shape
// until you notice why parseDNParam does the same: badRequest ends in
// c.Status(400).JSON(...), and JSON returns nil when the write succeeds. A
// helper that returned that error would hand the caller nil after refusing, and
// the handler would write a 400 and then carry on processing the very request
// it just rejected.
func changesetSizeOK(c *fiber.Ctx, changes []ChangeRequest) bool {
	if len(changes) == 0 {
		_ = badRequest(c, "A changeset needs at least one change.", "")
		return false
	}
	if len(changes) > MaxChangesetChanges {
		_ = badRequest(c,
			fmt.Sprintf("A changeset holds at most %d changes, and this one has %d.",
				MaxChangesetChanges, len(changes)),
			"The whole set is rendered and applied in one request, so it is bounded. "+
				"Apply what is staged, then stage the rest.")
		return false
	}
	return true
}

// planChangeRecords is changeRecords for POST /plan, which alone accepts a
// password change without its password (supplied at apply, since 1.43). An
// empty password is still refused, as everywhere.
func planChangeRecords(changes []ChangeRequest) ([]directory.ChangeRecord, error) {
	out := make([]directory.ChangeRecord, 0, len(changes))
	for i, ch := range changes {
		atApply := ch.Type == ChangeRequestTypeSetpassword && ch.NewPassword == nil
		if atApply {
			ch.NewPassword = ptr("x")
		}
		record, err := changeRecord(ch)
		if err != nil {
			return nil, fmt.Errorf("change %d: %w", i+1, err)
		}
		if atApply {
			record.NewPassword = ""
			record.PasswordAtApply = true
		}
		if err := record.ValidatePlanned(); err != nil {
			return nil, fmt.Errorf("change %d: %w", i+1, err)
		}
		out = append(out, record)
	}
	return out, nil
}

func changeRecords(changes []ChangeRequest) ([]directory.ChangeRecord, error) {
	out := make([]directory.ChangeRecord, 0, len(changes))
	for i, ch := range changes {
		record, err := changeRecord(ch)
		if err != nil {
			return nil, fmt.Errorf("change %d: %w", i+1, err)
		}
		if err := record.Validate(); err != nil {
			return nil, fmt.Errorf("change %d: %w", i+1, err)
		}
		out = append(out, record)
	}
	return out, nil
}

// changesetLDIF renders the whole set as one document.
//
// A password change has no LDIF form, so its notice is emitted as comments in
// place of a record. Omitting it would produce a document that silently
// describes fewer steps than the run performs.
func changesetLDIF(records []directory.ChangeRecord) string {
	var b strings.Builder
	b.WriteString("version: 1\n")
	for _, record := range records {
		b.WriteString("\n")
		// LDIFFolded already yields the notice for a password change, so a
		// changeset containing one still describes every step it performs.
		b.WriteString(withholdSensitive(record).LDIFFolded())
	}
	return b.String()
}

// ldifJoinPlaybook wraps every task in one playbook, in order.
func ldifJoinPlaybook(tasks []string) string {
	var b strings.Builder
	for i, t := range tasks {
		if i > 0 {
			b.WriteString("\n")
		}
		b.WriteString(strings.TrimRight(t, "\n"))
		b.WriteString("\n")
	}
	return ansible.Playbook(b.String())
}

// changesetWarnings reports what is wrong with the set as a whole.
//
// These are findings about ordering and overlap, which no single change can see
// on its own. None of them block: the directory is the authority on whether a
// run works, and a warning that turns out to be wrong should cost a reading,
// not a refusal.
func changesetWarnings(records []directory.ChangeRecord) []string {
	var warnings []string

	// An entry created before its parent fails, and the fix is to reorder.
	// Sorting the set automatically would be guessing at intent: a rename that
	// moves an entry under something created later is legitimate, and
	// rearranging it silently would change what the user reviewed.
	created := map[string]int{}
	for i, r := range records {
		if r.Type == directory.ChangeAdd {
			created[foldDN(r.DN)] = i
		}
	}
	for i, r := range records {
		if r.Type != directory.ChangeAdd {
			continue
		}
		parent := r.DN.Parent()
		if parent.IsEmpty() {
			continue
		}
		if at, ok := created[foldDN(parent)]; ok && at > i {
			warnings = append(warnings, fmt.Sprintf(
				"Change %d creates %s, but its parent is created later, at change %d. "+
					"Move the parent earlier or the directory will refuse it.",
				i+1, r.DN, at+1))
		}
	}

	// Deleting an entry that a later change still refers to.
	deleted := map[string]int{}
	for i, r := range records {
		if r.Type == directory.ChangeDelete {
			deleted[foldDN(r.DN)] = i
		}
	}
	for i, r := range records {
		if at, ok := deleted[foldDN(r.DN)]; ok && at < i {
			warnings = append(warnings, fmt.Sprintf(
				"Change %d acts on %s, which change %d deletes first.", i+1, r.DN, at+1))
		}
	}

	// The same entry changed more than once is legal and often deliberate, but
	// it is worth saying, because it is also what a double-click looks like.
	seen := map[string][]int{}
	for i, r := range records {
		key := foldDN(r.DN)
		seen[key] = append(seen[key], i+1)
	}
	for _, r := range records {
		positions := seen[foldDN(r.DN)]
		if len(positions) > 1 {
			warnings = append(warnings, fmt.Sprintf(
				"%s is changed %d times, at %s.", r.DN, len(positions), joinInts(positions)))
			delete(seen, foldDN(r.DN))
		}
	}
	return warnings
}

func foldDN(d dn.DN) string { return strings.ToLower(d.String()) }

// writtenAbove reports whether a change earlier in the run wrote target or an
// entry above it.
func writtenAbove(written map[string]bool, target dn.DN) bool {
	if len(written) == 0 {
		return false
	}
	for d := target; !d.IsEmpty(); d = d.Parent() {
		if written[foldDN(d)] {
			return true
		}
	}
	return false
}

func joinInts(ns []int) string {
	parts := make([]string, len(ns))
	for i, n := range ns {
		parts[i] = fmt.Sprintf("%d", n)
	}
	if len(parts) == 1 {
		return parts[0]
	}
	return strings.Join(parts[:len(parts)-1], ", ") + " and " + parts[len(parts)-1]
}

// errorBody renders an apply failure into the shape the API uses everywhere
// else, so a caller parses one error type rather than two.
// It carries the same explanation a single change would get. A changeset is
// where an unexplained result code is least welcome: the run has stopped, part
// of it has applied, and the operator has to decide what to do next.
func errorBody(err error, record directory.ChangeRecord, caps directory.Capabilities) Error {
	// Checked before the LDAP error it wraps. Reporting "upstream" beside a
	// state of "unknown" would have the outcome and the error disagreeing
	// about the same change, and a client reading only the error code --
	// which is the older half of this document -- would be told the
	// directory failed, which is the claim that cannot be supported.
	if errors.Is(err, directory.ErrWriteOutcomeUnknown) {
		return Error{
			Error: ErrorErrorWriteOutcomeUnknown,
			Message: "The connection was lost while this change was being sent, so whether the " +
				"directory applied it is unknown. Alder will not send it again by itself.",
			Detail: ptr(err.Error()),
		}
	}
	body := Error{Error: ErrorErrorUpstream, Message: err.Error()}
	var ldapErr *ldapdriver.Error
	if errors.As(err, &ldapErr) {
		// Only a code the directory actually sent, the same rule the
		// single-change path follows. The library numbers its own conditions
		// from 200 in the same field, and a run that stopped because the
		// connection died reported "LDAP result code 200" beside the record
		// it stopped on.
		if !ldapErr.IsClientSide() {
			code := int(ldapErr.Code)
			body.LdapCode = &code
		}
		if ldapErr.Diagnostic != "" {
			body.ServerMessage = ptr(ldapErr.Diagnostic)
		}
		if hint := ldapHint(ldapErr.Code, record, caps); hint != "" {
			body.Hint = &hint
		}
		// And where to look, the same as a single change gets. A changeset is
		// where this matters most: the run stopped, part of it applied, and
		// the operator has to decide what to do next.
		if remedy := ldapRemedy(ldapErr.Code, record, caps); remedy != nil {
			body.Remedy = remedy
		}
	}
	return body
}

// appearedOutcome is the outcome of a change a set stopped at because a
// container it deletes gained a child while it ran. The changes before it
// were applied, so it is not staleRefusal, whose "nothing was applied" would
// be false.
func appearedOutcome(i int, record directory.ChangeRecord, a *subtreeAppeared) Error {
	return Error{
		Error: ErrorErrorConflict,
		Cause: ptr(ErrorCausePlanStale),
		Message: fmt.Sprintf("Somebody added %s below %s while this set was deleting it, so the set "+
			"stopped here.", a.names(), a.container),
		Detail: ptr(fmt.Sprintf("Change %d (%s) and the changes after it were not applied; the changes "+
			"before it were. What is left of the subtree holds the new %s. Plan again to see what "+
			"deleting the rest would do now.", i+1, record.DN, pick(len(a.children) == 1, "entry", "entries"))),
		Affected: &[]ErrorAffected{{Index: i, Dn: record.DN.String()}},
	}
}

// appearedRefusal is the same, met before anything was applied.
func appearedRefusal(i int, record directory.ChangeRecord, a *subtreeAppeared) *Error {
	refusal := staleRefusal([]ErrorAffected{{Index: i, Dn: record.DN.String()}})
	refusal.Detail = ptr(fmt.Sprintf("Somebody added %s below %s after the plan, which change %d (%s) "+
		"would have had to delete too. Plan again to see what these changes would do now.",
		a.names(), a.container, i+1, record.DN))
	return refusal
}

// isNotAllowedOnNonLeaf reports the directory's refusal to delete an entry
// that still has children.
func isNotAllowedOnNonLeaf(err error) bool {
	var ldapErr *ldapdriver.Error
	return errors.As(err, &ldapErr) && !ldapErr.IsClientSide() && ldapErr.Code == ldap.LDAPResultNotAllowedOnNonLeaf
}

// plural is a count with its noun: "1 entry", "3 entries".
func plural(n int, one, many string) string {
	return fmt.Sprintf("%d %s", n, pick(n == 1, one, many))
}

// pick is a when cond holds, and b otherwise.
func pick(cond bool, a, b string) string {
	if cond {
		return a
	}
	return b
}
