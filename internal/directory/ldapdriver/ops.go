package ldapdriver

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/go-ldap/ldap/v3"

	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/dn"
	"github.com/hazame-hub/alder/internal/filter"
	"github.com/hazame-hub/alder/internal/schema"
)

// Schema reads and parses the subschema subentry, once per session.
//
// The DN comes from the RootDSE, never from a constant: OpenLDAP publishes
// cn=subschema and 389 DS publishes cn=schema, and hardcoding either is the
// vendor branching the charter forbids.
func (s *session) Schema(ctx context.Context) (*schema.Schema, error) {
	s.schemaMu.Lock()
	once := s.schemaOnce
	s.schemaMu.Unlock()
	once.Do(func() {
		sch, err := s.loadSchema(ctx)
		s.schemaMu.Lock()
		defer s.schemaMu.Unlock()
		// Only if this is still the current generation. A schema change
		// applied while this load was in flight has already invalidated it,
		// and writing a stale parse over the reset would undo that.
		if s.schemaOnce == once {
			s.schema, s.schemaErr = sch, err
		}
	})
	s.schemaMu.Lock()
	defer s.schemaMu.Unlock()
	return s.schema, s.schemaErr
}

func (s *session) loadSchema(ctx context.Context) (*schema.Schema, error) {
	subschemaDN := s.caps.SubschemaSubentry
	if subschemaDN == "" {
		return nil, errors.New("directory: the server published no subschemaSubentry, so the schema cannot be located")
	}
	req := ldap.NewSearchRequest(
		subschemaDN, ldap.ScopeBaseObject, ldap.NeverDerefAliases, 0, int(s.timeout.Seconds()), false,
		// The subschema entry is a subentry. OpenLDAP returns it for a plain
		// base search, but 389 DS requires the filter to name the object class
		// explicitly, and this filter satisfies both without a vendor check.
		"(objectClass=subschema)",
		schema.SubschemaAttributes,
		nil,
	)
	res, err := s.searchLocked(ctx, req)
	if err != nil || len(res.Entries) == 0 {
		// Fall back to the filter that matches anything. Some servers answer
		// the subschema search only this way, and the difference is not worth
		// a capability probe.
		req.Filter = "(objectClass=*)"
		res, err = s.searchLocked(ctx, req)
		if err != nil {
			return nil, fmt.Errorf("directory: reading the schema from %s: %w", subschemaDN, err)
		}
	}
	if len(res.Entries) == 0 {
		return nil, fmt.Errorf("directory: the schema entry %s returned nothing", subschemaDN)
	}

	e := res.Entries[0]
	attrs := make(map[string][]string, len(e.Attributes))
	for _, a := range e.Attributes {
		attrs[a.Name] = append(attrs[a.Name], a.Values...)
	}
	parsed := schema.Load(e.DN, attrs)
	if len(parsed.Errors) > 0 {
		s.logger.WarnContext(ctx, "some schema definitions did not parse",
			"subschema", e.DN, "failed", len(parsed.Errors), "loaded", parsed.Counts().ObjectClasses)
	}
	return parsed, nil
}

// Read returns one entry by DN.
//
// It is a base-scoped search rather than a distinct operation because LDAP has
// no read: reading an entry is searching at its DN with base scope, and saying
// so keeps one code path.
func (s *session) Read(ctx context.Context, target dn.DN, attrs []string) (*directory.Entry, error) {
	if len(attrs) == 0 {
		attrs = []string{"*", "+"}
	}
	req := ldap.NewSearchRequest(
		target.String(), ldap.ScopeBaseObject, ldap.NeverDerefAliases, 1, int(s.timeout.Seconds()), false,
		"(objectClass=*)", attrs, nil,
	)
	res, err := s.searchLocked(ctx, req)
	if err != nil {
		return nil, err
	}
	if len(res.Entries) == 0 {
		return nil, &Error{Code: ldap.LDAPResultNoSuchObject, Message: ldap.LDAPResultCodeMap[ldap.LDAPResultNoSuchObject]}
	}
	return convertEntry(res.Entries[0])
}

// Search runs a paged search, returning at most req.Limit entries.
//
// Pages are fetched in a loop rather than one page per call, because a page is
// a wire-level detail and a limit is what the caller actually means. The cookie
// of an unfinished search is returned so the caller can continue; it is only
// valid on this session's connection.
func (s *session) Search(ctx context.Context, req directory.SearchRequest) (*directory.SearchResult, error) {
	req.Normalise()

	rendered, err := req.Filter.Render()
	if err != nil {
		return nil, fmt.Errorf("directory: %w", err)
	}
	if req.Scope != directory.ScopeBase && rendered == everythingFilter {
		rendered = everythingWithSubentries
	}

	out := &directory.SearchResult{}
	base := req.BaseDN.String()
	var cookie []byte
	var gen uint64
	if len(req.Cookie) > 0 {
		gen = s.currentGen(base)
		raw, err := unstampCookie(gen, req.Cookie)
		if err != nil {
			return nil, err
		}
		cookie = raw
	}
	continuing := len(cookie) > 0

	for {
		remaining := req.Limit - len(out.Entries)
		if remaining <= 0 {
			out.Truncated = true
			break
		}
		// Normalise clamps PageSize into [1, MaxPageSize] and remaining is
		// positive here, so this is bounded well below the uint32 the control
		// takes. The bound is restated rather than assumed, because the caller
		// of Normalise is a long way from the conversion below and a page size
		// that wrapped would ask the server for a very different page than the
		// one intended.
		pageSize := min(req.PageSize, remaining)
		if pageSize < 1 {
			pageSize = 1
		}
		if pageSize > directory.MaxPageSize {
			pageSize = directory.MaxPageSize
		}

		search := ldap.NewSearchRequest(
			req.BaseDN.String(), ldapScope(req.Scope), ldap.NeverDerefAliases,
			0, int(s.timeout.Seconds()), req.TypesOnly,
			rendered, req.Attributes, nil,
		)
		if s.caps.Paging {
			paging := ldap.NewControlPaging(uint32(pageSize))
			if len(cookie) > 0 {
				paging.SetCookie(cookie)
			}
			search.Controls = append(search.Controls, paging)
		} else {
			// Without the paging control, the size limit is the only bound
			// available. The server answers sizeLimitExceeded when it has more,
			// which is reported as truncation rather than as a failure.
			search.SizeLimit = remaining
		}

		res, searchErr := s.searchLocked(ctx, search)
		if searchErr != nil {
			var le *Error
			if errors.As(searchErr, &le) && le.Code == ldap.LDAPResultSizeLimitExceeded {
				out.Truncated = true
				break
			}
			if continuing && len(out.Entries) == 0 && errors.As(searchErr, &le) &&
				le.Code == ldap.LDAPResultProtocolError {
				// OpenLDAP's answer to a cookie another paged search on the
				// connection has replaced. Said as what it is, so a caller
				// that can start over does, and one that cannot says why.
				return nil, fmt.Errorf("%w: %w", directory.ErrPagingCookieOutlived, searchErr)
			}
			return nil, searchErr
		}
		gen = s.currentGen(base)

		for _, e := range res.Entries {
			if rendered == everythingWithSubentries && isTombstone(e.DN) {
				continue
			}
			entry, convErr := convertEntry(e)
			if convErr != nil {
				return nil, convErr
			}
			out.Entries = append(out.Entries, entry)
		}
		out.Referrals = append(out.Referrals, res.Referrals...)

		if !s.caps.Paging {
			break
		}
		cookie = pagingCookie(res.Controls)
		if len(cookie) == 0 {
			break // the server has no more results
		}
		if len(out.Entries) >= req.Limit {
			out.Truncated = true
			break
		}
	}

	out.Cookie = stampCookie(gen, cookie)
	if len(out.Cookie) > 0 {
		out.Truncated = true
	}
	return out, nil
}

func pagingCookie(controls []ldap.Control) []byte {
	c := ldap.FindControl(controls, ldap.ControlTypePaging)
	if c == nil {
		return nil
	}
	paging, ok := c.(*ldap.ControlPaging)
	if !ok {
		return nil
	}
	return paging.Cookie
}

func ldapScope(s directory.Scope) int {
	switch s {
	case directory.ScopeBase:
		return ldap.ScopeBaseObject
	case directory.ScopeOneLevel:
		return ldap.ScopeSingleLevel
	default:
		return ldap.ScopeWholeSubtree
	}
}

// everythingFilter is the filter that means "every entry".
const everythingFilter = "(objectClass=*)"

// everythingWithSubentries is what a one-level or subtree search for every
// entry sends instead. 389 DS leaves an ldapSubEntry (roles, class of
// service, fine-grained password policy, replication conflicts) out of any
// search whose filter does not name that class, so a container holding only
// such an entry looked empty: the tree drew no expander and "Delete with
// contents" planned the container's delete, which the server then refused
// with notAllowedOnNonLeaf, half way through. Naming the class costs nothing
// on a server that has no such class: the other branch already matches.
//
// A deleted subentry's tombstone keeps the class, and on a replicated 389 DS
// naming it brings the tombstone back into view too, where it would read as a
// child that appeared. The filter cannot exclude it: a filter that mentions
// nsTombstone at all makes 389 DS return every tombstone. So results are
// sifted by isTombstone instead.
const everythingWithSubentries = "(|(objectClass=*)(objectClass=ldapSubEntry))"

// subentriesOnly finds what everythingWithSubentries adds, for HasChildren's
// second look.
const subentriesOnly = "(objectClass=ldapSubEntry)"

// isTombstone reports a 389 DS tombstone by its name: a single-valued
// nsuniqueid RDN above the RDN the entry had. A replication conflict entry,
// which is a real entry and does block a delete, has nsuniqueid as one value
// of a multi-valued RDN instead, and is kept.
func isTombstone(name string) bool {
	parsed, err := ldap.ParseDN(name)
	if err != nil || len(parsed.RDNs) < 2 || len(parsed.RDNs[0].Attributes) != 1 {
		return false
	}
	return strings.EqualFold(parsed.RDNs[0].Attributes[0].Type, "nsuniqueid")
}

// HasChildren reports whether an entry has any immediate children.
//
// The tree browser calls this per node to decide whether to draw an expander.
// It asks for one entry and no attributes, which is the cheapest question the
// protocol can answer.
func (s *session) HasChildren(ctx context.Context, target dn.DN) (bool, error) {
	has, err := s.hasChild(ctx, target, everythingFilter, 1)
	if err != nil || has {
		return has, err
	}
	// Nothing ordinary: look for a subentry, which 389 DS leaves out of the
	// first search (see everythingWithSubentries). A handful is asked for,
	// since a tombstone that matches does not count.
	return s.hasChild(ctx, target, subentriesOnly, 16)
}

// hasChild runs a one-level search that answers only whether something,
// tombstones aside, is there.
func (s *session) hasChild(ctx context.Context, target dn.DN, filter string, limit int) (bool, error) {
	req := ldap.NewSearchRequest(
		target.String(), ldap.ScopeSingleLevel, ldap.NeverDerefAliases,
		limit, int(s.timeout.Seconds()), false,
		filter,
		// "1.1" is the RFC 4511 OID meaning "no attributes at all".
		[]string{"1.1"}, nil,
	)
	res, err := s.searchLocked(ctx, req)
	if err != nil {
		var le *Error
		if errors.As(err, &le) && le.Code == ldap.LDAPResultSizeLimitExceeded {
			return true, nil
		}
		return false, err
	}
	for _, e := range res.Entries {
		if !isTombstone(e.DN) {
			return true, nil
		}
	}
	return false, nil
}

// Children returns the immediate children of an entry, for the tree browser.
func (s *session) Children(ctx context.Context, parent dn.DN, attrs []string, limit int, cookie []byte) (*directory.SearchResult, error) {
	return s.Search(ctx, directory.SearchRequest{
		BaseDN:     parent,
		Scope:      directory.ScopeOneLevel,
		Filter:     filter.Present("objectClass"),
		Attributes: attrs,
		Limit:      limit,
		Cookie:     cookie,
	})
}

// Apply performs a change. It is the only method in the package that writes.
//
// Everything above it in the application has already rendered this exact record
// as LDIF and had a person confirm it. Nothing here reinterprets the record: it
// maps one to one onto an LDAP operation.
func (s *session) Apply(ctx context.Context, ch directory.ChangeRecord) error {
	return s.apply(ctx, ch, "")
}

// ApplyAsserting is Apply with an RFC 4528 assertion on the write: the server
// evaluates the filter against the entry and performs the change only if it
// matches, in one operation, so nothing can change the entry between the
// check and the write. The filter is a precondition, not part of the change:
// when it holds, what is written is exactly the record.
//
// Refused outright on a server that does not advertise the control, rather
// than sent and ignored: a non-critical control a server does not know is
// skipped, and a critical one it does not know fails every write, and neither
// is the guarantee a caller asking for this is relying on.
func (s *session) ApplyAsserting(ctx context.Context, ch directory.ChangeRecord, assertion string) error {
	if assertion != "" && !s.caps.Assertion {
		return errors.New("directory: this server does not offer the LDAP Assertion control")
	}
	return s.apply(ctx, ch, assertion)
}

func (s *session) apply(ctx context.Context, ch directory.ChangeRecord, assertion string) error {
	if err := ch.Validate(); err != nil {
		return err
	}
	var controls []ldap.Control
	if assertion != "" {
		if ch.Type == directory.ChangeAdd || ch.Type == directory.ChangeSetPassword {
			// An add has no entry to evaluate the filter against, and a
			// password change is an extended operation this path does not
			// put controls on.
			return fmt.Errorf("directory: an assertion cannot accompany a %s", ch.Type)
		}
		control, err := newAssertionControl(assertion)
		if err != nil {
			return err
		}
		controls = []ldap.Control{control}
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errors.New("directory: the session is closed")
	}
	if err := ctx.Err(); err != nil {
		return err
	}

	// Routed by the DN being changed, so a schema write lands on the
	// configuration identity while an entry edit stays on the data one.
	l := s.connFor(ch.DN.String())

	// Reopened here if a previous operation left it broken, which is a first
	// attempt on a working connection and not a repeat of anything. That
	// distinction is the whole of Alder's position on retrying writes: a
	// change may be *sent* once after a reconnect, and a change that was
	// already sent is never sent again. See reconnect.go.
	conn, err := s.ready(ctx, l)
	if err != nil {
		return err
	}

	switch ch.Type {
	case directory.ChangeAdd:
		req := ldap.NewAddRequest(ch.DN.String(), nil)
		for _, a := range ch.Attrs {
			req.Attribute(a.Name, byteValuesToStrings(a.Values))
		}
		err = conn.Add(req)
	case directory.ChangeModify:
		req := ldap.NewModifyRequest(ch.DN.String(), controls)
		for _, m := range ch.Mods {
			vals := byteValuesToStrings(m.Values)
			switch m.Op {
			case directory.ModAdd:
				req.Add(m.Name, vals)
			case directory.ModReplace:
				req.Replace(m.Name, vals)
			case directory.ModDelete:
				// A delete with no values removes the attribute entirely; the
				// go-ldap API expresses that as an empty value slice, and the
				// distinction is preserved from the LDIF the user confirmed.
				req.Delete(m.Name, vals)
			}
		}
		err = conn.Modify(req)
	case directory.ChangeDelete:
		err = conn.Del(ldap.NewDelRequest(ch.DN.String(), controls))
	case directory.ChangeSetPassword:
		// RFC 3062. The server hashes according to its own configuration and
		// enforces its own password policy, which writing a hash into
		// userPassword would bypass. Both target servers advertise it; a server
		// that does not is told about rather than silently downgraded to a
		// client-side hash.
		if !s.caps.PasswordModify {
			return errors.New("directory: this server does not offer the LDAP Password Modify " +
				"extended operation, and Alder will not write a password hash directly")
		}
		req := ldap.NewPasswordModifyRequest(ch.DN.String(), "", ch.NewPassword)
		_, err = conn.PasswordModify(req)
	case directory.ChangeModRDN:
		newSuperior := ""
		if len(ch.NewSuperior) > 0 {
			newSuperior = ch.NewSuperior.String()
		}
		err = conn.ModifyDN(ldap.NewModifyDNWithControlsRequest(
			ch.DN.String(), ch.NewRDN, ch.DeleteOldRDN, newSuperior, controls))
	default:
		return fmt.Errorf("directory: unknown change type %q", ch.Type)
	}

	if err != nil {
		cleaned := withWriteDiagnostic(cleanLDAPError(err), err)
		if unusable, _ := classify(l, cleaned); unusable {
			s.markBroken(l, cleaned)
			// The connection died with the change in flight. It may have been
			// applied; nothing here can tell. Repeating it is the one thing
			// this driver will not do on its own.
			s.logger.WarnContext(ctx, "a change was interrupted and its outcome is unknown",
				"change", ch.Summary(), "connection", l.name, "error", cleaned)
			return unknownOutcome(ch, cleaned)
		}
		// The summary names the DN and the attributes touched, never a value.
		s.logger.WarnContext(ctx, "change rejected", "change", ch.Summary(), "error", cleaned)
		return cleaned
	}
	s.logger.InfoContext(ctx, "change applied", "change", ch.Summary())
	// A change to a schema entry changes what every later read of the schema
	// should see, including the one the entry editor uses to decide which
	// attributes an object class permits.
	if s.isSchemaTarget(ch.DN.String()) {
		s.invalidateSchema()
	}
	return nil
}

// isSchemaTarget reports whether a DN is one of the entries schema is written
// to. It compares against the targets found at connect time rather than
// pattern-matching the DN, so it says yes exactly when a schema change was
// what happened.
func (s *session) isSchemaTarget(target string) bool {
	_, ok := s.caps.SchemaWrite.Target(target)
	return ok
}

// byteValuesToStrings converts values for the go-ldap API, which takes strings.
//
// This is lossless: a Go string is a byte sequence and is not required to be
// valid UTF-8, so a JPEG survives the conversion unchanged. It is written out
// rather than inlined so that the reason is recorded where the conversion is.
func byteValuesToStrings(values [][]byte) []string {
	out := make([]string, len(values))
	for i, v := range values {
		out[i] = string(v)
	}
	return out
}

// SchemaDefinitions returns one schema entry's definitions as the server stores
// them.
//
// Deliberately not served from the parsed schema cache. The cache holds the
// subschema subentry's published view, and on a server whose schema lives in
// its configuration that view has had the ordering prefix stripped from every
// definition -- so a value taken from it would never match anything the server
// holds. This reads the write target itself.
func (s *session) SchemaDefinitions(ctx context.Context, targetDN string, kind directory.SchemaDefKind) ([]string, error) {
	target, ok := s.caps.SchemaWrite.Target(targetDN)
	if !ok {
		return nil, fmt.Errorf("directory: %q is not one of this server's schema entries", targetDN)
	}
	attr, err := s.caps.SchemaWrite.Attribute(kind)
	if err != nil {
		return nil, err
	}
	req := ldap.NewSearchRequest(target.DN, ldap.ScopeBaseObject, ldap.NeverDerefAliases,
		0, int(s.timeout.Seconds()), false, "(objectClass=*)", []string{attr}, nil)
	res, err := s.searchLocked(ctx, req)
	if err != nil {
		return nil, cleanLDAPError(err)
	}
	if len(res.Entries) == 0 {
		return nil, fmt.Errorf("directory: the schema entry %s could not be read", target.DN)
	}
	return res.Entries[0].GetAttributeValues(attr), nil
}

// visibilityProbeValue is the value the visibility probe compares against.
//
// A Compare needs one, and which one does not matter: the result code is the
// answer, not whether it matched. A value nothing could plausibly hold keeps
// the comparison itself uninteresting, and keeps the probe from being a way to
// guess at a value it is not allowed to read -- one bit per call about a
// constant is no oracle.
const visibilityProbeValue = "alder-visibility-probe"

// VisibilityOf asks the server whether an attribute is absent or merely hidden.
//
// Compare is the only operation that distinguishes them. A search omits a
// forbidden attribute exactly as it omits one the entry does not hold, so a
// feature that reports "only on the left" from a read alone is stating
// something it cannot know.
//
// Both target servers answer this the same way, which the conformance suite
// pins: no such attribute for absent, insufficient access for denied.
func (s *session) VisibilityOf(ctx context.Context, target dn.DN, attribute string) (directory.AttributeVisibility, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return directory.VisibilityUnknown, errors.New("directory: the session is closed")
	}
	if err := ctx.Err(); err != nil {
		return directory.VisibilityUnknown, err
	}

	// Compare answers true, false, or a result code. True and false both mean
	// the bind was allowed to look, which is the whole question here.
	l := s.connFor(target.String())
	conn, readyErr := s.ready(ctx, l)
	if readyErr != nil {
		return directory.VisibilityUnknown, readyErr
	}
	_, err := conn.Compare(target.String(), attribute, visibilityProbeValue)
	if err != nil {
		cleaned := cleanLDAPError(err)
		if unusable, retryable := classify(l, cleaned); unusable {
			s.markBroken(l, cleaned)
			if retryable {
				// A compare reads; asking again on a rebuilt connection puts
				// the same question to the same directory.
				if conn, readyErr = s.ready(ctx, l); readyErr != nil {
					return directory.VisibilityUnknown, readyErr
				}
				_, err = conn.Compare(target.String(), attribute, visibilityProbeValue)
			}
		}
	}
	if err == nil {
		return directory.VisibilityPresent, nil
	}

	cleaned := cleanLDAPError(err)
	var le *Error
	if !errors.As(cleaned, &le) {
		return directory.VisibilityUnknown, cleaned
	}
	switch le.Code {
	case ldap.LDAPResultCompareFalse, ldap.LDAPResultCompareTrue:
		return directory.VisibilityPresent, nil
	case ldap.LDAPResultNoSuchAttribute:
		return directory.VisibilityAbsent, nil
	case ldap.LDAPResultInsufficientAccessRights:
		return directory.VisibilityDenied, nil
	case ldap.LDAPResultNoSuchObject:
		// The entry itself is not visible, which a caller comparing two entries
		// it has already read should never see -- but "unknown" is the honest
		// answer rather than "absent".
		return directory.VisibilityUnknown, nil
	}
	return directory.VisibilityUnknown, cleaned
}
