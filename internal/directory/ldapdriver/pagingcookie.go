package ldapdriver

import (
	"encoding/binary"
	"sync/atomic"

	"github.com/hazame-hub/alder/internal/directory"
)

// A paged-results cookie names a search the server is running for one
// connection. Handed to another -- a second session, or this one after a
// reconnect -- OpenLDAP refuses it, but 389 DS 3.1.2 silently starts the
// search again from the first entry and ends it after one page, so a listing
// continued that way came back short and said it was complete (NEW-3 of the
// 2026-12-25 review). Nothing in the server's answer tells the two apart.
//
// So the cookie Search hands out is the server's, stamped with the connection
// that issued it, and a cookie stamped with another connection is refused
// before the server sees it, with directory.ErrPagingCookieOutlived. Callers
// that can carry on another way (the tree and /search, which know how many
// entries came before) do; the rest report it.

var connGen atomic.Uint64

// nextConnGen returns a number no other connection of this process has had.
func nextConnGen() uint64 { return connGen.Add(1) }

const stampLen = 8

func stampCookie(gen uint64, raw []byte) []byte {
	if len(raw) == 0 {
		return nil
	}
	out := make([]byte, stampLen, stampLen+len(raw))
	binary.BigEndian.PutUint64(out, gen)
	return append(out, raw...)
}

// unstampCookie returns the server's cookie from one Search issued on the
// connection gen, or ErrPagingCookieOutlived.
func unstampCookie(gen uint64, cookie []byte) ([]byte, error) {
	if len(cookie) <= stampLen || binary.BigEndian.Uint64(cookie[:stampLen]) != gen {
		return nil, directory.ErrPagingCookieOutlived
	}
	return cookie[stampLen:], nil
}

// currentGen is the generation of the connection a search under base would
// use now.
func (s *session) currentGen(base string) uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.connFor(base).gen
}
