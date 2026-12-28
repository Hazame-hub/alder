package ldapdriver

import (
	"testing"

	ber "github.com/go-asn1-ber/asn1-ber"
	"github.com/go-ldap/ldap/v3"

	"github.com/hazame-hub/alder/internal/directory"
)

// The control is what RFC 4528 says it is: the OID, critical, and a value that
// is the filter encoded exactly as a search carries one.
func TestTheAssertionControlEncodesTheFilterCritically(t *testing.T) {
	const filter = `(entryCSN=20261225101500.123456Z#000000#000#000000)`
	control, err := newAssertionControl(filter)
	if err != nil {
		t.Fatalf("newAssertionControl: %v", err)
	}
	decoded := ber.DecodePacket(control.Encode().Bytes())
	if len(decoded.Children) != 3 {
		t.Fatalf("the control has %d parts, want type, criticality and value", len(decoded.Children))
	}
	if got := decoded.Children[0].Value; got != directory.OIDAssertion {
		t.Errorf("control type = %v, want %s", got, directory.OIDAssertion)
	}
	if got, _ := decoded.Children[1].Value.(bool); !got {
		t.Error("the assertion is not critical, so a server could skip it")
	}
	inner := ber.DecodePacket(decoded.Children[2].Data.Bytes())
	got, err := ldap.DecompileFilter(inner)
	if err != nil {
		t.Fatalf("the control value is not a filter: %v", err)
	}
	if got != filter {
		t.Errorf("filter = %s, want %s", got, filter)
	}
}

func TestAnAssertionThatIsNotAFilterIsRefused(t *testing.T) {
	if _, err := newAssertionControl("entryCSN=x"); err == nil {
		t.Error("an unparenthesised filter was accepted")
	}
}
