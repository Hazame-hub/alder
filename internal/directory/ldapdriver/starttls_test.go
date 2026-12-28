package ldapdriver

import (
	"errors"
	"testing"

	"github.com/go-ldap/ldap/v3"
)

// go-ldap formats a StartTLS handshake failure with %v, so the x509 error is
// gone by the time it is returned; a certificate failure is still marked as
// one, and nothing else is.
func TestAStartTLSCertificateFailureIsMarked(t *testing.T) {
	// As go-ldap builds it: the handshake error is formatted, not wrapped.
	cert := ldap.NewError(ldap.ErrorNetwork, errors.New(
		"TLS handshake failed (tls: failed to verify certificate: x509: certificate signed by unknown authority)"))
	reset := ldap.NewError(ldap.ErrorNetwork, errors.New("TLS handshake failed (EOF)"))

	if err := startTLSError("ldap.example.test:389", cert); !errors.Is(err, ErrCertificateRejected) {
		t.Errorf("a certificate failure is not marked: %v", err)
	}
	if err := startTLSError("ldap.example.test:389", reset); errors.Is(err, ErrCertificateRejected) {
		t.Errorf("a reset connection is marked as a certificate failure: %v", err)
	}
	var ldapErr *ldap.Error
	if err := startTLSError("ldap.example.test:389", cert); !errors.As(err, &ldapErr) {
		t.Errorf("the go-ldap error is no longer wrapped: %v", err)
	}
}
