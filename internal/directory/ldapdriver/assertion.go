package ldapdriver

import (
	"fmt"

	ber "github.com/go-asn1-ber/asn1-ber"
	"github.com/go-ldap/ldap/v3"

	"github.com/hazame-hub/alder/internal/directory"
)

// assertionControl is the LDAP Assertion control of RFC 4528. go-ldap has no
// type for it, so it is written out here: a control whose value is a Filter,
// BER-encoded exactly as a search request carries one.
//
// It is always sent critical. RFC 4528 leaves that to the client, and a
// non-critical assertion is one a server may skip -- which would make the write
// unconditional while Alder believed it guarded.
type assertionControl struct {
	filter string
	packet *ber.Packet
}

func newAssertionControl(filter string) (*assertionControl, error) {
	packet, err := ldap.CompileFilter(filter)
	if err != nil {
		return nil, fmt.Errorf("directory: the assertion %q is not a filter: %w", filter, err)
	}
	return &assertionControl{filter: filter, packet: packet}, nil
}

// GetControlType implements ldap.Control.
func (c *assertionControl) GetControlType() string { return directory.OIDAssertion }

// Encode implements ldap.Control.
func (c *assertionControl) Encode() *ber.Packet {
	packet := ber.Encode(ber.ClassUniversal, ber.TypeConstructed, ber.TagSequence, nil, "Control")
	packet.AppendChild(ber.NewString(ber.ClassUniversal, ber.TypePrimitive, ber.TagOctetString,
		directory.OIDAssertion, "Control Type (Assertion)"))
	packet.AppendChild(ber.NewBoolean(ber.ClassUniversal, ber.TypePrimitive, ber.TagBoolean, true, "Criticality"))
	value := ber.Encode(ber.ClassUniversal, ber.TypePrimitive, ber.TagOctetString, nil, "Control Value (Assertion)")
	value.AppendChild(c.packet)
	packet.AppendChild(value)
	return packet
}

// String implements ldap.Control.
func (c *assertionControl) String() string {
	return fmt.Sprintf("Control Type: Assertion (%q)  Criticality: true  Filter: %s", directory.OIDAssertion, c.filter)
}
