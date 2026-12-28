package cli

import (
	"bytes"
	"fmt"
	"strings"
	"testing"

	"github.com/hazame-hub/alder/internal/apiclient"
)

// F-6: the reference line names the entries and the attribute, which the
// plan holds, rather than only counting them.
func TestPlanReferencesNameTheReferrers(t *testing.T) {
	referrers := []string{"cn=fcg,ou=groups,dc=alder,dc=test"}
	var b bytes.Buffer
	renderReferences(&b, apiclient.PlanReferenceImpact{Count: 1, Dangling: 1, Referrers: &referrers,
		ByAttribute: []apiclient.PlanReferenceCount{{Attribute: "memberUid", Count: 1}}})
	want := "named by 1 entry through memberUid; 1 would be left dangling\n               cn=fcg,ou=groups,dc=alder,dc=test\n"
	if !strings.Contains(b.String(), want) {
		t.Errorf("got:\n%s", b.String())
	}

	many := make([]string, 8)
	for i := range many {
		many[i] = fmt.Sprintf("cn=g%d,dc=alder,dc=test", i)
	}
	b.Reset()
	renderReferences(&b, apiclient.PlanReferenceImpact{Count: 8, Referrers: &many})
	if !strings.Contains(b.String(), "cn=g4,") || strings.Contains(b.String(), "cn=g5,") ||
		!strings.Contains(b.String(), "... and 3 more") {
		t.Errorf("got:\n%s", b.String())
	}
}
