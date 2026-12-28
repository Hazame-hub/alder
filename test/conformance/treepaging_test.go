//go:build conformance

package conformance

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"testing"

	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/directory/ldapdriver"
)

// The tree used to stop at the first 500 children of a node, with "more
// children than were listed" and no way to the rest. Every child is now
// reachable: a page of at most 500, and a continuation for the next.
//
// Two ways through, on both servers. Straight through, following each cookie.
// And with a paged search on the same session between every page, which on a
// server that keeps one paged search per connection outlives the tree's
// cookie; the tree must still carry on exactly where it stopped. Either way
// the pages together are every child, once, and the last page says nothing is
// hidden -- counted against every page, not only the last one.
const (
	treePagingOU       = "ou=fix2-tree," + suffix
	treePagingChildren = 1203
	treePagingLimit    = 500
)

func treePagingChild(i int) string {
	return fmt.Sprintf("cn=fix2-child-%04d,%s", i, treePagingOU)
}

func clearTreePagingOU(t *testing.T, sess directory.Session) {
	t.Helper()
	// Twelve hundred deletes are most of this test's time. With no OU there
	// can be no child below it, so a clean harness -- the usual case before
	// the test -- costs one read instead.
	var le *ldapdriver.Error
	if _, err := sess.Read(ctx(t), mustDN(t, treePagingOU), []string{"1.1"}); errors.As(err, &le) && le.IsNoSuchObject() {
		return
	}
	for i := range treePagingChildren {
		deleteQuietly(t, sess, treePagingChild(i))
	}
	deleteQuietly(t, sess, treePagingOU)
}

func TestTheTreeReachesEveryChildPastOnePage(t *testing.T) {
	eachServer(t, func(t *testing.T, s server, sess directory.Session) {
		clearTreePagingOU(t, sess)
		t.Cleanup(func() { clearTreePagingOU(t, sess) })

		mustApply(t, sess, directory.ChangeRecord{DN: mustDN(t, treePagingOU), Type: directory.ChangeAdd, Attrs: []directory.Attribute{
			{Name: "objectClass", Values: bs("top", "organizationalUnit")},
			{Name: "ou", Values: bs("fix2-tree")},
		}})
		for i := range treePagingChildren {
			mustApply(t, sess, directory.ChangeRecord{DN: mustDN(t, treePagingChild(i)), Type: directory.ChangeAdd, Attrs: []directory.Attribute{
				{Name: "objectClass", Values: bs("top", "organizationalRole")},
				{Name: "cn", Values: bs(fmt.Sprintf("fix2-child-%04d", i))},
			}})
		}

		client, base := alder(t, s)

		for _, way := range []struct {
			name    string
			between func(t *testing.T)
		}{
			{"following each cookie", nil},
			{"with a paged search between pages", func(t *testing.T) {
				res := post(t, client, base+"/search",
					fmt.Sprintf(`{"baseDn":%q,"scope":"sub","filter":"(objectClass=*)","limit":3,"pageSize":1}`, suffix))
				if res.status != http.StatusOK {
					t.Fatalf("the search between pages: status %d\n%s", res.status, res.body)
				}
			}},
		} {
			t.Run(way.name, func(t *testing.T) {
				seen := map[string]bool{}
				cookie := ""
				for page := 0; ; page++ {
					if page > treePagingChildren/treePagingLimit+2 {
						t.Fatalf("still paging after %d pages", page)
					}
					if page > 0 && way.between != nil {
						way.between(t)
					}
					target := fmt.Sprintf("%s/tree?limit=%d&dn=%s", base, treePagingLimit, url.QueryEscape(treePagingOU))
					if cookie != "" {
						target += "&cookie=" + url.QueryEscape(cookie)
					}
					res := get(t, client, target)
					if res.status != http.StatusOK {
						t.Fatalf("page %d: status %d\n%s", page, res.status, res.body)
					}
					var out struct {
						Nodes          []struct{ Dn string } `json:"nodes"`
						Cookie         *string               `json:"cookie"`
						Truncated      *bool                 `json:"truncated"`
						HiddenChildren *int                  `json:"hiddenChildren"`
					}
					if err := json.Unmarshal([]byte(res.body), &out); err != nil {
						t.Fatalf("page %d: %v\n%s", page, err, res.body)
					}
					if len(out.Nodes) > treePagingLimit {
						t.Fatalf("page %d holds %d children, past the limit of %d", page, len(out.Nodes), treePagingLimit)
					}
					for _, n := range out.Nodes {
						if seen[n.Dn] {
							t.Fatalf("page %d repeats %s", page, n.Dn)
						}
						seen[n.Dn] = true
					}
					more := out.Truncated != nil && *out.Truncated
					if (out.Cookie != nil) != more {
						t.Fatalf("page %d: cookie present=%v but truncated=%v", page, out.Cookie != nil, more)
					}
					if out.Cookie == nil {
						if out.HiddenChildren != nil {
							t.Errorf("the last page claims %d hidden children of a container the administrator reads in full",
								*out.HiddenChildren)
						}
						break
					}
					cookie = *out.Cookie
				}
				if len(seen) != treePagingChildren {
					t.Fatalf("reached %d of %d children", len(seen), treePagingChildren)
				}
				for i := range treePagingChildren {
					if want := treePagingChild(i); !seen[want] {
						t.Fatalf("%s was never listed", want)
					}
				}
			})
		}
	})
}
