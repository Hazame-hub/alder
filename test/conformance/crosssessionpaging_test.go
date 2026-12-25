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

// NEW-3 and NEW-4 of the 2026-12-25 review. A paging cookie belongs to the
// connection that issued it. Sent through another session, 389 DS answered it
// by starting the listing over and ending it after one page, so the tree and
// /search came back short and said they were complete; on OpenLDAP a /search
// continuation after any other paged search on the session failed with an
// opaque "Protocol Error". Both now carry on where they stopped, on both
// servers, the tree and /search alike: straight through, with a paged search
// between pages, and alternating between two sessions.

const crossPagingChildren = 257

func TestPagedListingsContinueAcrossSessionsAndOtherSearches(t *testing.T) {
	eachServer(t, func(t *testing.T, s server, sess directory.Session) {
		fix3Base(t, sess)
		ou := "ou=paging," + fix3Root
		addOU(t, sess, ou)
		for i := range crossPagingChildren {
			mustApply(t, sess, directory.ChangeRecord{DN: mustDN(t, fmt.Sprintf("cn=p%04d,%s", i, ou)),
				Type: directory.ChangeAdd, Attrs: []directory.Attribute{
					{Name: "objectClass", Values: bs("top", "organizationalRole")},
					{Name: "cn", Values: bs(fmt.Sprintf("p%04d", i))},
				}})
		}
		clientA, baseA := alder(t, s)
		clientB, baseB := alder(t, s)

		otherSearch := func(t *testing.T) {
			res := post(t, clientA, baseA+"/search",
				fmt.Sprintf(`{"baseDn":%q,"scope":"sub","filter":"(objectClass=*)","limit":3,"pageSize":1}`, suffix))
			if res.status != http.StatusOK {
				t.Fatalf("the search between pages: status %d\n%s", res.status, res.body)
			}
		}
		type caller struct {
			client *http.Client
			base   string
		}
		ways := []struct {
			name    string
			between func(t *testing.T)
			// on picks the session that asks for page n.
			on func(n int) caller
		}{
			{"following each cookie", nil, func(int) caller { return caller{clientA, baseA} }},
			{"with a paged search between pages", otherSearch, func(int) caller { return caller{clientA, baseA} }},
			{"alternating sessions", nil, func(n int) caller {
				if n%2 == 1 {
					return caller{clientB, baseB}
				}
				return caller{clientA, baseA}
			}},
		}

		listings := []struct {
			name string
			page func(t *testing.T, c caller, cookie string) (dns []string, next string, truncated bool)
		}{
			{"tree", func(t *testing.T, c caller, cookie string) ([]string, string, bool) {
				target := fmt.Sprintf("%s/tree?limit=100&dn=%s", c.base, url.QueryEscape(ou))
				if cookie != "" {
					target += "&cookie=" + url.QueryEscape(cookie)
				}
				res := get(t, c.client, target)
				if res.status != http.StatusOK {
					t.Fatalf("status %d\n%s", res.status, res.body)
				}
				var out struct {
					Nodes     []struct{ Dn string } `json:"nodes"`
					Cookie    *string               `json:"cookie"`
					Truncated *bool                 `json:"truncated"`
				}
				if err := json.Unmarshal([]byte(res.body), &out); err != nil {
					t.Fatalf("%v\n%s", err, res.body)
				}
				dns := make([]string, 0, len(out.Nodes))
				for _, n := range out.Nodes {
					dns = append(dns, n.Dn)
				}
				return dns, deref(out.Cookie), out.Truncated != nil && *out.Truncated
			}},
			{"search", func(t *testing.T, c caller, cookie string) ([]string, string, bool) {
				body := fmt.Sprintf(`{"baseDn":%q,"scope":"one","filter":"(objectClass=*)","attributes":["cn"],"limit":100,"pageSize":50`, ou)
				if cookie != "" {
					body += fmt.Sprintf(`,"cookie":%q`, cookie)
				}
				res := post(t, c.client, c.base+"/search", body+"}")
				if res.status != http.StatusOK {
					t.Fatalf("status %d\n%s", res.status, res.body)
				}
				var out struct {
					Entries   []struct{ Dn string } `json:"entries"`
					Cookie    *string               `json:"cookie"`
					Truncated bool                  `json:"truncated"`
				}
				if err := json.Unmarshal([]byte(res.body), &out); err != nil {
					t.Fatalf("%v\n%s", err, res.body)
				}
				dns := make([]string, 0, len(out.Entries))
				for _, e := range out.Entries {
					dns = append(dns, e.Dn)
				}
				return dns, deref(out.Cookie), out.Truncated
			}},
		}

		for _, listing := range listings {
			for _, way := range ways {
				t.Run(listing.name+" "+way.name, func(t *testing.T) {
					seen := map[string]bool{}
					cookie := ""
					for n := 0; ; n++ {
						if n > crossPagingChildren/100+2 {
							t.Fatalf("still paging after %d pages", n)
						}
						if n > 0 && way.between != nil {
							way.between(t)
						}
						dns, next, truncated := listing.page(t, way.on(n), cookie)
						for _, d := range dns {
							if seen[d] {
								t.Fatalf("page %d repeats %s: the listing started over", n, d)
							}
							seen[d] = true
						}
						if next == "" {
							if truncated {
								t.Fatalf("page %d says truncated with no cookie to continue", n)
							}
							break
						}
						cookie = next
					}
					if len(seen) != crossPagingChildren {
						t.Fatalf("reached %d of %d entries, and the last page said that was all",
							len(seen), crossPagingChildren)
					}
				})
			}
		}
	})
}
