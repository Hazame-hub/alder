package api

import (
	"strings"
	"testing"

	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/dn"
	"github.com/hazame-hub/alder/internal/plan"
)

// A preview says the size of the withheld value, not of the placeholder:
// withheld twice, every password read "withheld (18 bytes)" or 19.
func TestPreviewWithholdsOnceAndSaysTheValuesSize(t *testing.T) {
	rec := directory.ChangeRecord{DN: dn.MustParse("uid=a,dc=alder,dc=test"), Type: directory.ChangeAdd,
		Attrs: []directory.Attribute{{Name: "objectClass", Values: [][]byte{[]byte("person")}},
			{Name: "userPassword", Values: [][]byte{[]byte("ab")}}}}
	item, err := (&Server{}).planItem(t.Context(), plan.Item{DN: rec.DN, Action: plan.ActionAdd, Record: rec},
		nil, directory.Capabilities{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	preview := item.Preview
	if !strings.Contains(preview.Ldif, "userPassword: withheld (2 bytes)") || strings.Contains(preview.Ldif, "ab\n") {
		t.Errorf("preview:\n%s", preview.Ldif)
	}
}
