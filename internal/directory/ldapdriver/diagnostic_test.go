package ldapdriver

import (
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/go-ldap/ldap/v3"

	"github.com/hazame-hub/alder/internal/directory"
)

// A refused write keeps the server's own words where they are about the
// change's content, and only there.
func TestAWriteKeepsTheDiagnosticOnlyForContentCodes(t *testing.T) {
	refusal := func(code uint16, text string) error {
		return &ldap.Error{ResultCode: code, Err: errors.New(text)}
	}
	cases := []struct {
		name string
		raw  error
		want string
	}{
		{"object class violation", refusal(ldap.LDAPResultObjectClassViolation,
			"attribute \"mail\" not allowed\n"), `attribute "mail" not allowed`},
		{"invalid syntax", refusal(ldap.LDAPResultInvalidAttributeSyntax,
			"member: value #0 invalid per syntax"), "member: value #0 invalid per syntax"},
		{"control characters", refusal(ldap.LDAPResultConstraintViolation,
			"password\x00 too\tshort"), "password  too short"},
		// Not about the change's content: the text is withheld, as for a read.
		{"insufficient access", refusal(ldap.LDAPResultInsufficientAccessRights,
			"no write access to parent"), ""},
		{"no such object", refusal(ldap.LDAPResultNoSuchObject, "cn=hidden,dc=x"), ""},
	}
	for _, tc := range cases {
		got := withWriteDiagnostic(cleanLDAPError(tc.raw), tc.raw)
		var le *Error
		if !errors.As(got, &le) {
			t.Fatalf("%s: %T is not a driver error", tc.name, got)
		}
		if le.Diagnostic != tc.want {
			t.Errorf("%s: diagnostic = %q, want %q", tc.name, le.Diagnostic, tc.want)
		}
		// Never in Error(), which is what reaches the logs.
		if tc.want != "" && strings.Contains(le.Error(), tc.want) {
			t.Errorf("%s: the diagnostic leaked into Error(): %q", tc.name, le.Error())
		}
	}

	long := strings.Repeat("x", 1000)
	got := withWriteDiagnostic(cleanLDAPError(refusal(ldap.LDAPResultObjectClassViolation, long)),
		refusal(ldap.LDAPResultObjectClassViolation, long))
	var le *Error
	if !errors.As(got, &le) {
		t.Fatalf("%T is not a driver error", got)
	}
	if len(le.Diagnostic) > maxDiagnostic+len("…") {
		t.Errorf("a %d-byte diagnostic was kept whole", len(le.Diagnostic))
	}
}

// A connection that cannot be reopened is the directory being away, which the
// API tells apart from a fault in Alder by this sentinel alone.
func TestAFailedReopenIsUnreachable(t *testing.T) {
	dialErr := errors.New("dial tcp 127.0.0.1:11636: connect: connection refused")
	err := fmt.Errorf("directory: the directory connection was lost and could not be reopened: %w",
		unreachable{dialErr})
	if !errors.Is(err, directory.ErrUnreachable) {
		t.Error("a failed reopen is not directory.ErrUnreachable")
	}
	if !errors.Is(err, dialErr) || !strings.Contains(err.Error(), "connection refused") {
		t.Errorf("the dial error is lost: %v", err)
	}
}

// OpenLDAP publishes no vendorName and names itself by its RootDSE's class.
func TestTheServerIsNamedFromItsRootDSE(t *testing.T) {
	cases := []struct {
		name  string
		attrs map[string][]string
		want  string
	}{
		{"vendorName", map[string][]string{"vendorName": {"389 Project"}, "objectClass": {"top"}}, "389 Project"},
		{"OpenLDAP's root class", map[string][]string{"objectClass": {"top", "OpenLDAProotDSE"}}, "OpenLDAP"},
		{"nothing to go on", map[string][]string{"objectClass": {"top"}}, ""},
	}
	for _, tc := range cases {
		if got := vendorName(ldap.NewEntry("", tc.attrs)); got != tc.want {
			t.Errorf("%s: vendor = %q, want %q", tc.name, got, tc.want)
		}
	}
}
