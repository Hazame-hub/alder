package ldapdriver

import "testing"

func TestIsTombstoneTellsATombstoneFromAConflictEntry(t *testing.T) {
	for name, want := range map[string]bool{
		"nsuniqueid=a29fad05-030511f2-9938ca9d-2153869c,cn=sub,ou=x,dc=a": true,
		"nsuniqueid=a29fad05-030511f2-9938ca9d-2153869c+cn=sub,ou=x,dc=a": false, // a conflict entry
		"cn=sub,ou=x,dc=a": false,
		"nsuniqueid=ffffffff-ffffffff-ffffffff-ffffffff": false,
		"not a dn": false,
	} {
		if got := isTombstone(name); got != want {
			t.Errorf("isTombstone(%q) = %v, want %v", name, got, want)
		}
	}
}
