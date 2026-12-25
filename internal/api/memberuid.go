package api

import (
	"context"

	"github.com/hazame-hub/alder/internal/directory"
	"github.com/hazame-hub/alder/internal/dn"
	"github.com/hazame-hub/alder/internal/filter"
	"github.com/hazame-hub/alder/internal/schema"
)

// A posixGroup's memberUid names a person by login, and /references already
// finds those groups by the subject's uid values (memberUidTerms). The member
// list, the member audit and the plan's reference impact used to stop there:
// every memberUid was "unresolvable" or "not a DN", whether or not somebody
// held the login (GAP-4 of the 2026-12-25 review). They now resolve it the
// same way, in the other direction: a login names the entries, in the
// group's naming context, whose uid holds exactly that value -- exactly,
// because memberUid compares with caseExactIA5Match on both target servers,
// while a search on uid matches regardless of case.

// loginResolver resolves memberUid logins to the entries that hold them.
type loginResolver struct {
	r        directory.Reader
	contexts []dn.DN
	cache    map[string][]dn.DN
}

// newLoginResolver returns nil where the schema has no user-writable
// memberUid or no uid, and there is then nothing to resolve.
func newLoginResolver(r directory.Reader, sch *schema.Schema) *loginResolver {
	if sch == nil {
		return nil
	}
	at := sch.AttributeType("memberUid")
	if at == nil || sch.EffectiveNoUserModification(at) || sch.EffectiveUsage(at).Operational() {
		return nil
	}
	if sch.AttributeType("uid") == nil {
		return nil
	}
	return &loginResolver{r: r, contexts: dataContexts(r.Capabilities()), cache: map[string][]dn.DN{}}
}

// isLoginAttr reports whether a membership attribute holds logins.
func isLoginAttr(attr string) bool { return foldName(attr) == "memberuid" }

// contextOf is the naming context holding d, the narrowest when nested.
func (l *loginResolver) contextOf(d dn.DN) (dn.DN, bool) {
	var best dn.DN
	found := false
	for _, c := range l.contexts {
		if d.HasSuffix(c) && (!found || len(c) > len(best)) {
			best, found = c, true
		}
	}
	return best, found
}

// resolve returns the entries in the naming context of near whose uid is
// exactly login: none, one, or -- a login held twice -- two, which is all a
// caller needs to call it ambiguous.
func (l *loginResolver) resolve(ctx context.Context, login string, near dn.DN) ([]dn.DN, error) {
	base, ok := l.contextOf(near)
	if !ok || login == "" {
		return nil, nil
	}
	key := base.Key() + "\x00" + login
	if got, ok := l.cache[key]; ok {
		return got, nil
	}
	res, err := l.r.Search(ctx, directory.SearchRequest{
		BaseDN: base, Scope: directory.ScopeSubtree, Filter: filter.Equal("uid", login),
		Attributes: []string{"uid"}, Limit: 10,
	})
	if err != nil {
		return nil, err
	}
	var out []dn.DN
	for _, e := range res.Entries {
		if holdsExactly(e, "uid", login) {
			out = append(out, e.DN)
			if len(out) == 2 {
				break
			}
		}
	}
	l.cache[key] = out
	return out, nil
}

// holdsExactly reports whether e holds value, byte for byte, in attr.
func holdsExactly(e *directory.Entry, attr, value string) bool {
	for name, values := range e.Attributes {
		if foldName(name) != foldName(attr) {
			continue
		}
		for _, v := range values {
			if string(v) == value {
				return true
			}
		}
	}
	return false
}
