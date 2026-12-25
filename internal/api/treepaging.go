package api

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"hash/fnv"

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
// entry's mark; a version 1 token still decodes, with no mark.
const (
	treeContinuationV1      = 1
	treeContinuationVersion = 2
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
	// cookie is the paging cookie as the driver gave it.
	cookie []byte
}

func encodeTreeContinuation(offset int, cookie []byte) string {
	return encodeContinuation(treeContinuation{offset: offset, cookie: cookie})
}

func encodeContinuation(c treeContinuation) string {
	buf := make([]byte, 0, 5+binary.MaxVarintLen64+len(c.cookie))
	buf = append(buf, treeContinuationVersion)
	buf = binary.AppendUvarint(buf, uint64(max(c.offset, 0)))
	buf = binary.BigEndian.AppendUint32(buf, c.first)
	buf = append(buf, c.cookie...)
	return base64.RawURLEncoding.EncodeToString(buf)
}

var errNotOurContinuation = errors.New("not a tree continuation Alder issued")

func decodeTreeContinuation(s string) (treeContinuation, error) {
	if s == "" {
		return treeContinuation{}, nil
	}
	raw, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil || len(raw) < 2 || (raw[0] != treeContinuationVersion && raw[0] != treeContinuationV1) {
		return treeContinuation{}, errNotOurContinuation
	}
	offset, n := binary.Uvarint(raw[1:])
	if n <= 0 || offset > maxTreeOffset {
		return treeContinuation{}, errNotOurContinuation
	}
	rest := raw[1+n:]
	out := treeContinuation{offset: int(offset)}
	if raw[0] == treeContinuationVersion {
		if len(rest) < 4 {
			return treeContinuation{}, errNotOurContinuation
		}
		out.first = binary.BigEndian.Uint32(rest[:4])
		rest = rest[4:]
	}
	out.cookie = rest
	return out, nil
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
