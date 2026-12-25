package ldapdriver

import (
	"errors"
	"strings"
	"testing"

	"github.com/go-ldap/ldap/v3"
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
