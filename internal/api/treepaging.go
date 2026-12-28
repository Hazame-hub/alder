package api

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"hash/fnv"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/dn"
)

// --- tree continuation ------------------------------------------------------
//
// A tree page past the first is asked for with a continuation, and the
// continuation carries two things: the server's paged-results cookie, and how
// many children came before it.
//
// The cookie alone is not enough to make every child reachable. It belongs to
// the connection, and a server may hold only one paged search per connection:
// OpenLDAP does, so a search, a second big container opened, or a reconnect in
// between leaves the tree holding a cookie the server now refuses. A "Load
// more" that then failed would be the 500-children wall again with an error
// message on it. So when the server refuses the cookie, the listing starts
// over and steps past the children already shown, a page at a time and
// keeping none of them, and carries on from there. That costs a re-read of
// what was skipped, which is only paid when the cookie was lost, and never
// holds more than one page in memory.
//
// The order is the server's, which is stable for a container nobody is
// changing. One that changes between pages can shift a child across the
// boundary, so it is shown twice or not at all until the container is
// reopened; that is what any paging over a live directory does.

// treeContinuationVersion is the token's first byte, so a later format can
// be told apart from this one rather than misread. Version 2 added the first
// entry's mark; version 3 (NEW-F3 of the 2026-12-25 final review) the request
// binding and the token's own nonce. Earlier versions are refused: a token
// lives as long as a listing, and one without a binding is the cookie that
// 389 DS misapplied.
const treeContinuationVersion = 3

// continuationBindingSize and continuationNonceSize are the lengths of the
// two fixed fields version 3 adds after the mark.
const (
	continuationBindingSize = 8
	continuationNonceSize   = 8
)

// maxTreeOffset bounds the offset a client may ask to skip to. It is far
// past any container the tree is meant for -- the hint points at search well
// before -- and stops a forged token from asking for an unbounded re-read.
const maxTreeOffset = 10_000_000

// treeSkipPage is how many children a re-read steps over per request.
const treeSkipPage = 1000

// treeContinuation is a continuation of a paged listing: the tree's, and
// since NEW-4 of the 2026-12-25 review also /search's.
type treeContinuation struct {
	// offset is how many entries earlier pages held.
	offset int
	// first marks the listing's first entry (entryMark), 0 for unknown. A
	// continued page that begins with it is the listing starting over, which
	// is what a server that lost the search may do instead of refusing the
	// cookie.
	first uint32
	// binding is pagingBinding of the request the token was issued for, at
	// offset. A token sent with another request is refused before its
	// cookie reaches the server.
	binding [continuationBindingSize]byte
	// nonce names this token among every token the process issues, so a
	// second use of it can be told from the first (continuationLedger).
	nonce [continuationNonceSize]byte
	// cookie is the paging cookie as the driver gave it.
	cookie []byte
}

// pagingQuery is what a continuation is bound to: the listing it continues.
// The tree's is its parent, one level, every entry, and the tree's own
// attributes; /search's is the request's base, scope, filter and attributes.
type pagingQuery struct {
	kind   string
	base   dn.DN
	scope  directory.Scope
	filter string
	attrs  []string
}

// pagingBinding is a digest of a listing and of the position in it a token
// continues from. It is a digest, not a MAC: it stops a token being sent with
// a request it was not issued for, by mistake or by a client that kept the
// wrong cookie, and a client forging one gains nothing a request of its own
// could not ask for. It names no session, because a continuation carried to
// another session continues (NEW-3).
func pagingBinding(q pagingQuery, offset int) [continuationBindingSize]byte {
	h := sha256.New()
	field := func(s string) {
		_, _ = h.Write(binary.AppendUvarint(nil, uint64(len(s))))
		_, _ = h.Write([]byte(s))
	}
	field(q.kind)
	field(q.base.Key())
	field(strconv.Itoa(int(q.scope)))
	field(q.filter)
	attrs := make([]string, len(q.attrs))
	for i, a := range q.attrs {
		attrs[i] = strings.ToLower(strings.TrimSpace(a))
	}
	sort.Strings(attrs)
	field(strconv.Itoa(len(attrs)))
	for _, a := range attrs {
		field(a)
	}
	field(strconv.Itoa(offset))
	var out [continuationBindingSize]byte
	copy(out[:], h.Sum(nil))
	return out
}

// issueContinuation is the token for the page after one that ended at offset
// with cookie, bound to q, with a nonce of its own.
func issueContinuation(q pagingQuery, offset int, first uint32, cookie []byte) string {
	c := treeContinuation{offset: offset, first: first, cookie: cookie, binding: pagingBinding(q, offset)}
	if _, err := rand.Read(c.nonce[:]); err != nil {
		// crypto/rand does not fail on the platforms Alder runs on; a zero
		// nonce only weakens replay detection for this one token.
		c.nonce = [continuationNonceSize]byte{}
	}
	return encodeContinuation(c)
}

func encodeTreeContinuation(offset int, cookie []byte) string {
	return encodeContinuation(treeContinuation{offset: offset, cookie: cookie})
}

func encodeContinuation(c treeContinuation) string {
	buf := make([]byte, 0, 1+binary.MaxVarintLen64+4+continuationBindingSize+continuationNonceSize+len(c.cookie))
	buf = append(buf, treeContinuationVersion)
	buf = binary.AppendUvarint(buf, uint64(max(c.offset, 0)))
	buf = binary.BigEndian.AppendUint32(buf, c.first)
	buf = append(buf, c.binding[:]...)
	buf = append(buf, c.nonce[:]...)
	buf = append(buf, c.cookie...)
	return base64.RawURLEncoding.EncodeToString(buf)
}

var errNotOurContinuation = errors.New("not a tree continuation Alder issued")

func decodeTreeContinuation(s string) (treeContinuation, error) {
	if s == "" {
		return treeContinuation{}, nil
	}
	raw, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil || len(raw) < 2 || raw[0] != treeContinuationVersion {
		return treeContinuation{}, errNotOurContinuation
	}
	offset, n := binary.Uvarint(raw[1:])
	if n <= 0 || offset > maxTreeOffset {
		return treeContinuation{}, errNotOurContinuation
	}
	rest := raw[1+n:]
	if len(rest) < 4+continuationBindingSize+continuationNonceSize {
		return treeContinuation{}, errNotOurContinuation
	}
	out := treeContinuation{offset: int(offset)}
	out.first = binary.BigEndian.Uint32(rest[:4])
	rest = rest[4:]
	copy(out.binding[:], rest[:continuationBindingSize])
	rest = rest[continuationBindingSize:]
	copy(out.nonce[:], rest[:continuationNonceSize])
	out.cookie = rest[continuationNonceSize:]
	return out, nil
}

// matches reports whether a continuation was issued for q: the zero
// continuation, the first page, matches every query.
func (c treeContinuation) matches(q pagingQuery) bool {
	if c.offset == 0 && len(c.cookie) == 0 && c.binding == [continuationBindingSize]byte{} {
		return true
	}
	return c.binding == pagingBinding(q, c.offset)
}

// --- replay -----------------------------------------------------------------
//
// NEW-F3 of the 2026-12-25 final review: 389 DS answers a paging cookie it has
// already answered with the page after the one it gave, so a client that sent
// a continuation twice -- a retry after a lost response, typically -- was
// handed the next page in place of the one it asked for and lost a page
// without a sign. OpenLDAP repeats the page. Nothing in the cookie says which
// a server does, so each token carries a nonce, and a token is spent the first
// time a page is answered from it: a second use is refused with 409, and the
// client starts the listing again, which every client already knows how to do.

// continuationLedgerSize bounds the tokens the process remembers as spent. A
// token older than the last this many is forgotten, and a replay of it is
// answered as the first use was; at sixteen bytes a token it is about a
// megabyte at most.
const continuationLedgerSize = 1 << 16

// continuationLedger is the set of spent continuations, oldest forgotten
// first.
type continuationLedger struct {
	mu    sync.Mutex
	spent map[[continuationNonceSize]byte]bool
	order [][continuationNonceSize]byte
	next  int
}

func newContinuationLedger() *continuationLedger {
	return &continuationLedger{spent: map[[continuationNonceSize]byte]bool{}}
}

// claim spends a continuation, reporting false if it was already spent. The
// zero continuation (the first page) is never spent. A claim whose page then
// fails is given back with release, so a retry of a failed request works.
func (l *continuationLedger) claim(c treeContinuation) bool {
	if l == nil || c.nonce == [continuationNonceSize]byte{} {
		return true
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.spent[c.nonce] {
		return false
	}
	if len(l.order) < continuationLedgerSize {
		l.order = append(l.order, c.nonce)
	} else {
		delete(l.spent, l.order[l.next])
		l.order[l.next] = c.nonce
		l.next = (l.next + 1) % continuationLedgerSize
	}
	l.spent[c.nonce] = true
	return true
}

// release gives back a claim whose page was not answered.
func (l *continuationLedger) release(c treeContinuation) {
	if l == nil || c.nonce == [continuationNonceSize]byte{} {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	// Left in order: the slot is reused in its turn, and deleting a nonce
	// that is no longer there is harmless.
	delete(l.spent, c.nonce)
}

// entryMark is a short, non-zero mark of a DN, enough to recognise the first
// entry of a listing when a continued page begins with it again.
func entryMark(d dn.DN) uint32 {
	h := fnv.New32a()
	_, _ = h.Write([]byte(d.Key()))
	if m := h.Sum32(); m != 0 {
		return m
	}
	return 1
}

// firstMark is the mark a listing carries forward: the one it was given, or,
// on its first page, its first entry's.
func firstMark(cont treeContinuation, res *directory.SearchResult) uint32 {
	if cont.first != 0 || cont.offset > 0 || res == nil || len(res.Entries) == 0 {
		return cont.first
	}
	return entryMark(res.Entries[0].DN)
}

// pageFetch reads up to limit entries of one listing, continuing from cookie.
// Every call must ask for the same search, so a cookie one leaves is one the
// next can continue.
type pageFetch func(ctx context.Context, limit int, cookie []byte) (*directory.SearchResult, error)

// listChildrenFrom returns the page of children that follows a continuation.
func listChildrenFrom(
	ctx context.Context,
	browser treeBrowser,
	parent dn.DN,
	attrs []string,
	limit int,
	cont treeContinuation,
) (*directory.SearchResult, error) {
	return pageFrom(ctx, func(ctx context.Context, n int, cookie []byte) (*directory.SearchResult, error) {
		return browser.Children(ctx, parent, attrs, n, cookie)
	}, limit, cont)
}

// pageFrom returns the page of a listing that follows a continuation.
//
// With the zero continuation it is the first page. With a cookie the server
// still honours, it is the server's own next page. With one it refuses, or one
// it answers by starting the listing over, it is the same page found by
// starting over and stepping past cont.offset entries.
func pageFrom(ctx context.Context, fetch pageFetch, limit int, cont treeContinuation) (*directory.SearchResult, error) {
	if len(cont.cookie) > 0 {
		res, err := fetch(ctx, limit, cont.cookie)
		if err == nil && !restarted(res, cont) {
			return res, nil
		}
		if err != nil && (ctx.Err() != nil || cont.offset == 0) {
			return res, err
		}
		// Refused (most often the cookie was outlived by another paged
		// search on the connection, or issued on another one), or answered
		// from the start. Whatever the cause, the re-read below answers the
		// same question without it, and if the cause was the base itself
		// (gone, or no longer readable) the re-read fails the same way and
		// that is the error the user sees.
	}
	if cont.offset == 0 {
		return fetch(ctx, limit, nil)
	}

	var cookie []byte
	for skipped := 0; skipped < cont.offset; {
		step, err := fetch(ctx, min(cont.offset-skipped, treeSkipPage), cookie)
		if err != nil {
			return nil, err
		}
		skipped += len(step.Entries)
		cookie = step.Cookie
		if len(cookie) == 0 {
			// The listing holds no more than was already shown: it shrank
			// since the last page, and there is nothing after it.
			return &directory.SearchResult{Referrals: step.Referrals}, nil
		}
		if len(step.Entries) == 0 {
			// A server that hands back a cookie and no entries would loop
			// here for ever; stopping is the only safe answer.
			return &directory.SearchResult{}, nil
		}
	}
	return fetch(ctx, limit, cookie)
}

// restarted reports that a continued page is the listing's first page again.
func restarted(res *directory.SearchResult, cont treeContinuation) bool {
	return cont.first != 0 && cont.offset > 0 && res != nil && len(res.Entries) > 0 &&
		entryMark(res.Entries[0].DN) == cont.first
}
