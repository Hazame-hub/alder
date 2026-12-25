package api

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"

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
// be told apart from this one rather than misread.
const treeContinuationVersion = 1

// maxTreeOffset bounds the offset a client may ask to skip to. It is far
// past any container the tree is meant for -- the hint points at search well
// before -- and stops a forged token from asking for an unbounded re-read.
const maxTreeOffset = 10_000_000

// treeSkipPage is how many children a re-read steps over per request.
const treeSkipPage = 1000

type treeContinuation struct {
	// offset is how many children earlier pages held.
	offset int
	// cookie is the server's paged-results cookie, as it gave it.
	cookie []byte
}

func encodeTreeContinuation(offset int, cookie []byte) string {
	buf := make([]byte, 0, 1+binary.MaxVarintLen64+len(cookie))
	buf = append(buf, treeContinuationVersion)
	buf = binary.AppendUvarint(buf, uint64(max(offset, 0)))
	buf = append(buf, cookie...)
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
	return treeContinuation{offset: int(offset), cookie: raw[1+n:]}, nil
}

// listChildrenFrom returns the page of children that follows a continuation.
//
// With the zero continuation it is the first page. With a cookie the server
// still honours, it is the server's own next page. With one it refuses, it
// is the same page found by starting over and stepping past cont.offset
// children.
func listChildrenFrom(
	ctx context.Context,
	browser treeBrowser,
	parent dn.DN,
	attrs []string,
	limit int,
	cont treeContinuation,
) (*directory.SearchResult, error) {
	if len(cont.cookie) > 0 {
		res, err := browser.Children(ctx, parent, attrs, limit, cont.cookie)
		if err == nil || ctx.Err() != nil || cont.offset == 0 {
			return res, err
		}
		// Refused: most often the cookie was outlived by another paged
		// search on the connection. Whatever the cause, the re-read below
		// answers the same question without it, and if the cause was the
		// container itself (gone, or no longer readable) the re-read fails
		// the same way and that is the error the user sees.
	}
	if cont.offset == 0 {
		return browser.Children(ctx, parent, attrs, limit, nil)
	}

	var cookie []byte
	for skipped := 0; skipped < cont.offset; {
		// The same attributes as the real page, so the cookie this leaves
		// behind is one for the same search.
		step, err := browser.Children(ctx, parent, attrs, min(cont.offset-skipped, treeSkipPage), cookie)
		if err != nil {
			return nil, err
		}
		skipped += len(step.Entries)
		cookie = step.Cookie
		if len(cookie) == 0 {
			// The container holds no more than was already shown: it shrank
			// since the last page, and there is nothing after it.
			return &directory.SearchResult{Referrals: step.Referrals}, nil
		}
		if len(step.Entries) == 0 {
			// A server that hands back a cookie and no entries would loop
			// here for ever; stopping is the only safe answer.
			return &directory.SearchResult{}, nil
		}
	}
	return browser.Children(ctx, parent, attrs, limit, cookie)
}
