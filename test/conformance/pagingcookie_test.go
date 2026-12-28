//go:build conformance

package conformance

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"testing"

	"github.com/hazame-hub/alder/internal/directory"
)

// A paged-results cookie is the server's bytes. OpenLDAP's is a counter that
// grows with every paged search on a connection, so from the 128th one on it
// holds a byte that a JSON string cannot carry: the continuation came back as
// U+FFFD and failed with a protocol error. 389 DS's cookie is ASCII and never
// showed it. So this pages one entry at a time far enough past that point, on
// both servers, and checks every page continues where the last one stopped.
func TestPagingCookiesSurviveTheAPI(t *testing.T) {
	eachServer(t, func(t *testing.T, s server, _ directory.Session) {
		client, base := alder(t, s)

		seen := map[string]bool{}
		cookie := ""
		for page := range 160 {
			body := fmt.Sprintf(`{"baseDn":%q,"scope":"one","filter":"(objectClass=*)","limit":1,"pageSize":1`,
				"ou=people,"+suffix)
			if cookie != "" {
				body += fmt.Sprintf(`,"cookie":%q`, cookie)
			}
			res := post(t, client, base+"/search", body+"}")
			if res.status != http.StatusOK {
				t.Fatalf("page %d: status %d\n%s", page, res.status, res.body)
			}
			var out struct {
				Entries []struct {
					Dn string `json:"dn"`
				} `json:"entries"`
				Cookie *string `json:"cookie"`
			}
			if err := json.Unmarshal([]byte(res.body), &out); err != nil {
				t.Fatalf("page %d: %v", page, err)
			}
			for _, e := range out.Entries {
				if seen[e.Dn] {
					t.Fatalf("page %d repeats %s: the cookie did not continue the search", page, e.Dn)
				}
				seen[e.Dn] = true
			}
			if out.Cookie == nil {
				t.Fatalf("page %d carried no cookie, with ou=people holding more entries", page)
			}
			cookie = *out.Cookie
		}

		// The tree takes the same cookie for the children after a page.
		first := get(t, client, base+"/tree?limit=10&dn="+url.QueryEscape("ou=people,"+suffix))
		var page struct {
			Nodes     []struct{ Dn string } `json:"nodes"`
			Cookie    *string               `json:"cookie"`
			Truncated *bool                 `json:"truncated"`
		}
		if err := json.Unmarshal([]byte(first.body), &page); err != nil {
			t.Fatalf("decoding the tree page: %v\n%s", err, first.body)
		}
		if page.Cookie == nil || page.Truncated == nil || !*page.Truncated {
			t.Fatalf("a parent with more children than the page says nothing about the rest: %s", first.body)
		}
		listed := map[string]bool{}
		for _, n := range page.Nodes {
			listed[n.Dn] = true
		}
		next := get(t, client, base+"/tree?limit=10&dn="+url.QueryEscape("ou=people,"+suffix)+
			"&cookie="+url.QueryEscape(*page.Cookie))
		if next.status != http.StatusOK {
			t.Fatalf("the next tree page: status %d\n%s", next.status, next.body)
		}
		if err := json.Unmarshal([]byte(next.body), &page); err != nil {
			t.Fatalf("decoding the next tree page: %v", err)
		}
		if len(page.Nodes) == 0 {
			t.Fatal("the next tree page is empty")
		}
		for _, n := range page.Nodes {
			if listed[n.Dn] {
				t.Errorf("the next tree page repeats %s", n.Dn)
			}
		}
	})
}
