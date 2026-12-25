package api

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"testing"

	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/dn"
)

// pagedContainer is a treeBrowser over one container, paging the way a
// server that keeps one paged search per connection does: a cookie is valid
// until any other paged search starts, and then the server refuses it.
type pagedContainer struct {
	children []string
	// live is the cookie the server would currently honour.
	live string
	// serial makes every issued cookie distinct, as OpenLDAP's counter does.
	serial int
	// calls counts the Children requests, and largest the biggest page asked.
	calls, largest int
}

var errCookieRefused = errors.New("paged results cookie is invalid")

func (p *pagedContainer) HasChildren(context.Context, dn.DN) (bool, error) { return false, nil }

func (p *pagedContainer) Children(_ context.Context, _ dn.DN, _ []string, limit int, cookie []byte) (*directory.SearchResult, error) {
	p.calls++
	p.largest = max(p.largest, limit)
	start := 0
	if len(cookie) > 0 {
		if string(cookie) != p.live {
			return nil, errCookieRefused
		}
		var serial int
		if _, err := fmt.Sscanf(string(cookie), "%d:%d", &serial, &start); err != nil {
			return nil, err
		}
	}
	end := min(start+limit, len(p.children))
	out := &directory.SearchResult{}
	for _, c := range p.children[start:end] {
		out.Entries = append(out.Entries, directory.NewEntry(dn.MustParse(c)))
	}
	p.live = ""
	if end < len(p.children) {
		p.serial++
		p.live = fmt.Sprintf("%d:%d", p.serial, end)
		out.Cookie = []byte(p.live)
		out.Truncated = true
	}
	return out, nil
}

// interrupt is another paged search on the same connection.
func (p *pagedContainer) interrupt() { p.serial++; p.live = "other" }

func containerOf(n int) *pagedContainer {
	p := &pagedContainer{}
	for i := range n {
		p.children = append(p.children, fmt.Sprintf("cn=child%05d,ou=big,dc=alder,dc=test", i))
	}
	return p
}

// pageThrough follows continuations the way the tree does, through the same
// encode and decode the handler uses, calling between before every page after
// the first.
func pageThrough(t *testing.T, p *pagedContainer, limit int, between func()) []string {
	t.Helper()
	parent := dn.MustParse("ou=big,dc=alder,dc=test")
	var seen []string
	token := ""
	for page := 0; ; page++ {
		if page > 1000 {
			t.Fatal("the continuation never ended")
		}
		cont, err := decodeTreeContinuation(token)
		if err != nil {
			t.Fatalf("page %d: decoding a continuation Alder issued: %v", page, err)
		}
		if page > 0 && between != nil {
			between()
		}
		res, err := listChildrenFrom(context.Background(), p, parent, childListingAttrs, limit, cont)
		if err != nil {
			t.Fatalf("page %d: %v", page, err)
		}
		if len(res.Entries) > limit {
			t.Fatalf("page %d holds %d children, more than the limit of %d", page, len(res.Entries), limit)
		}
		for _, e := range res.Entries {
			seen = append(seen, e.DN.String())
		}
		if len(res.Cookie) == 0 {
			return seen
		}
		token = encodeTreeContinuation(cont.offset+len(res.Entries), res.Cookie)
	}
}

func assertEveryChildOnce(t *testing.T, p *pagedContainer, seen []string) {
	t.Helper()
	if len(seen) != len(p.children) {
		t.Fatalf("reached %d of %d children", len(seen), len(p.children))
	}
	for i, got := range seen {
		if got != p.children[i] {
			t.Fatalf("child %d is %s, want %s: a page repeated or skipped children", i, got, p.children[i])
		}
	}
}

// The audit's case: a container past the tree's page size. Every child is
// reachable, a page at a time, and no page is bigger than asked.
func TestEveryChildIsReachablePastTheFirstPage(t *testing.T) {
	p := containerOf(1234)
	seen := pageThrough(t, p, 500, nil)
	assertEveryChildOnce(t, p, seen)
	if p.calls != 3 {
		t.Errorf("listing 1234 children in pages of 500 took %d requests, want 3", p.calls)
	}
}

// Another paged search between pages outlives the cookie. The listing still
// continues exactly where it stopped, by re-reading past what was shown,
// and never asks for more than a bounded page at once.
func TestTheNextPageIsFoundWhenTheServerRefusesTheCookie(t *testing.T) {
	p := containerOf(2600)
	seen := pageThrough(t, p, 500, p.interrupt)
	assertEveryChildOnce(t, p, seen)
	if p.largest > treeSkipPage {
		t.Errorf("a request asked for %d children at once; the bound is %d", p.largest, treeSkipPage)
	}
}

// A container that shrank below what was already shown has nothing after it.
func TestAContainerThatShrankEndsTheListing(t *testing.T) {
	p := containerOf(1200)
	parent := dn.MustParse("ou=big,dc=alder,dc=test")
	first, err := listChildrenFrom(context.Background(), p, parent, nil, 500, treeContinuation{})
	if err != nil {
		t.Fatal(err)
	}
	cont := treeContinuation{offset: len(first.Entries), cookie: first.Cookie}
	p.children = p.children[:300]
	p.interrupt()
	next, err := listChildrenFrom(context.Background(), p, parent, nil, 500, cont)
	if err != nil {
		t.Fatal(err)
	}
	if len(next.Entries) != 0 || len(next.Cookie) != 0 {
		t.Errorf("got %d children and cookie %q after the container shrank", len(next.Entries), next.Cookie)
	}
}

// A first page never carries an error from a cookie: there is none.
func TestTheFirstPageIsTheServersFirstPage(t *testing.T) {
	p := containerOf(10)
	res, err := listChildrenFrom(context.Background(), p, dn.MustParse("ou=big,dc=alder,dc=test"),
		nil, 500, treeContinuation{})
	if err != nil || len(res.Entries) != 10 || res.Truncated {
		t.Fatalf("got %v entries=%d truncated=%v", err, len(res.Entries), res.Truncated)
	}
}

func TestTreeContinuationsRoundTripAnyCookieBytes(t *testing.T) {
	// OpenLDAP's cookie is a little-endian counter, not text.
	cookie := []byte{0x86, 0x00, 0xff, 0x00, 0x00, 0x00, 0x00, 0x00}
	got, err := decodeTreeContinuation(encodeTreeContinuation(1500, cookie))
	if err != nil {
		t.Fatal(err)
	}
	if got.offset != 1500 || string(got.cookie) != string(cookie) {
		t.Errorf("got offset %d cookie %x", got.offset, got.cookie)
	}
	if got, err := decodeTreeContinuation(""); err != nil || got.offset != 0 || got.cookie != nil {
		t.Errorf("an absent continuation is the first page, got %+v, %v", got, err)
	}
}

func TestContinuationsAlderDidNotIssueAreRefused(t *testing.T) {
	tooFar := append([]byte{treeContinuationVersion}, binary.AppendUvarint(nil, maxTreeOffset+1)...)
	for name, token := range map[string]string{
		"not base64":       "%%%",
		"wrong version":    "AwE",
		"v2 without mark":  "AgE",
		"only a version":   "AQ",
		"offset too far":   encodeRaw(append(tooFar, 'x')),
		"truncated varint": encodeRaw([]byte{treeContinuationVersion, 0x80}),
	} {
		if _, err := decodeTreeContinuation(token); err == nil {
			t.Errorf("%s: %q was accepted", name, token)
		}
	}
}

func encodeRaw(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

// restartingContainer is a server that answers a cookie it does not know by
// starting the listing over -- 389 DS's answer to a cookie from another
// connection -- rather than refusing it.
type restartingContainer struct{ *pagedContainer }

func (r restartingContainer) Children(ctx context.Context, parent dn.DN, attrs []string, limit int, cookie []byte) (*directory.SearchResult, error) {
	if len(cookie) > 0 && string(cookie) != r.live {
		cookie = nil
	}
	return r.pagedContainer.Children(ctx, parent, attrs, limit, cookie)
}

// NEW-3: a continued page that begins with the listing's first entry is the
// server starting over, and the listing carries on past what was shown
// instead of ending short.
func TestAServerThatRestartsTheListingIsCaught(t *testing.T) {
	p := containerOf(1200)
	r := restartingContainer{p}
	parent := dn.MustParse("ou=big,dc=alder,dc=test")
	first, err := listChildrenFrom(context.Background(), r, parent, nil, 500, treeContinuation{})
	if err != nil {
		t.Fatal(err)
	}
	cont := treeContinuation{offset: len(first.Entries), cookie: first.Cookie}
	cont.first = firstMark(treeContinuation{}, first)
	cont, err = decodeTreeContinuation(encodeContinuation(cont))
	if err != nil {
		t.Fatal(err)
	}
	p.interrupt()
	next, err := listChildrenFrom(context.Background(), r, parent, nil, 500, cont)
	if err != nil {
		t.Fatal(err)
	}
	if len(next.Entries) == 0 || next.Entries[0].DN.String() != p.children[500] {
		t.Fatalf("the second page begins with %v, want %s", next.Entries[0].DN, p.children[500])
	}
}

// A version 1 token, issued before the mark, still continues.
func TestAVersionOneContinuationStillDecodes(t *testing.T) {
	raw := append([]byte{treeContinuationV1}, binary.AppendUvarint(nil, 500)...)
	raw = append(raw, "7:500"...)
	got, err := decodeTreeContinuation(encodeRaw(raw))
	if err != nil || got.offset != 500 || got.first != 0 || string(got.cookie) != "7:500" {
		t.Fatalf("got %+v, %v", got, err)
	}
}
