//go:build conformance

package conformance

import (
	"testing"

	"github.com/hazame-hub/alder/internal/directory"
)

// Both servers name themselves. 389 DS publishes vendorName; OpenLDAP does
// not, and names itself by its RootDSE's object class. Without a name the
// overview said the server was not identified, and a preflight or a schema
// diff between an OpenLDAP server and itself reported two different products.
func TestEachServerNamesItself(t *testing.T) {
	eachServer(t, func(t *testing.T, s server, sess directory.Session) {
		if sess.Capabilities().VendorName == "" {
			t.Errorf("%s did not name itself", s.name)
		}
	})
}
