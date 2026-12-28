package ldapdriver

import (
	"context"
	"slices"

	"github.com/go-ldap/ldap/v3"

	"github.com/hazame-hub/alder/internal/dn"
)

// oidRealAttributesOnly is 389 DS's Real Attributes Only control: a search
// carrying it returns the values stored in the entry and leaves out the ones a
// Class of Service, a role or another virtual-attribute provider computes.
const oidRealAttributesOnly = "2.16.840.1.113730.3.4.17"

// RealAttributeNames returns the names of the attributes target stores, as
// against those a virtual-attribute provider adds when it is read. ok is
// false on a server that does not offer the control, where every attribute a
// read returns is taken to be stored.
//
// A self-checking write deletes values by name and adds them back. A value a
// Class of Service supplies is not in the entry, so naming it fails with
// noSuchAttribute, which read as "someone changed this entry" and stopped
// every guarded delete of an entry a CoS covers.
func (s *session) RealAttributeNames(ctx context.Context, target dn.DN) (names []string, ok bool, err error) {
	if !slices.Contains(s.caps.SupportedControls, oidRealAttributesOnly) {
		return nil, false, nil
	}
	req := ldap.NewSearchRequest(
		target.String(), ldap.ScopeBaseObject, ldap.NeverDerefAliases, 1, int(s.timeout.Seconds()), false,
		"(objectClass=*)", []string{"*"},
		[]ldap.Control{ldap.NewControlString(oidRealAttributesOnly, true, "")},
	)
	res, err := s.searchLocked(ctx, req)
	if err != nil {
		return nil, false, err
	}
	if len(res.Entries) == 0 {
		return nil, true, nil
	}
	for _, a := range res.Entries[0].Attributes {
		names = append(names, a.Name)
	}
	return names, true, nil
}
