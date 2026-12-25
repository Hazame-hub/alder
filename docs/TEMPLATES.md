# Entry templates

"New user" and "New group" without knowing which object classes and
attributes a person needs. A template is the shape of a new entry, written down
once: its classes, the few things someone types, and the values derived from
them. It can also take a number from the directory: the next free `uidNumber`
or `gidNumber`.

A template never writes. "Review" turns it into an ordinary add change, which
you see as exact LDIF and apply (or stage) through the same dialog every other
change goes through.

## Using one

On **Directory → Users** or **Groups**, **New user** / **New group** opens a
short form: where to create the entry, then the template's fields. The jump
palette (Ctrl K) offers the same two commands from any page. **Review**
asks the server to fill the template in. That is when the next free number is
found, and the review's title says which number it is and why ("uidNumber
10301, the next free after 10300").

**Create under** starts at the template's `parent` when it names one.
Otherwise it starts at the entry that already holds the most users (or
groups) in that naming context, `ou=people` on a typical directory, read
from the view's own search when the form opens; on an empty directory it is
the suffix. It is a suggestion like any other value in the form.

For a new user the form also offers, all optional:

- **The primary group by name.** A template field named `gidNumber` is shown
  as a list of the directory's groups that carry a `gidNumber`, each with its
  number; **Another number…** brings back the plain box.
- **Member of.** Groups to put the new user in. Each is a modification of that
  group, written in the attribute the group names its members by (`member`,
  `uniqueMember` or `memberUid`), exactly as **Add to group** on a person's
  page writes it.
- **Set an initial password**, typed or generated (with Copy). It is set by
  the directory's password modify operation after the add, as the Password
  dialog sets one, so the server hashes it under its own policy and it is
  never part of the add's LDIF.

With none of these the add goes to the usual review dialog. With any of them
the form stages the add, then the password, then one change per group, in the
changeset, and opens the changeset with a plan of the whole set: nothing is
written until it is applied there. A group that cannot take the user (it
permits no membership attribute, say) is named, and the rest is staged.

The button appears only when a template for that view fits the connected
server's schema, and never on a `--read-only` Alder.

## The built-in templates

| Name | View | Classes | Number |
|---|---|---|---|
| `posix-user` | Users | `inetOrgPerson`, `posixAccount` | `uidNumber`, 10000-60000 |
| `posix-group` | Groups | `posixGroup` (where it is structural: OpenLDAP) | `gidNumber`, 10000-60000 |
| `posix-group-of-names` | Groups | `groupOfNames` + `posixGroup` (where posixGroup is auxiliary: 389 DS) | `gidNumber`, 10000-60000 |
| `group-of-names` | Groups | `groupOfNames`, with a first member | none |

A built-in is listed only on a server whose schema accepts it, so each server
sees one POSIX group variant. `posix-user` derives `cn` from first and last
name, `homeDirectory` as `/home/<uid>` and sets `loginShell` to `/bin/bash`; it
asks for the primary group's `gidNumber`, which the form offers by group name.

## Your own templates

`alder serve --templates DIR` reads every `*.template.yaml` file directly in
`DIR` at start. A file with the same `name` as a built-in replaces it. A file
that is not a valid template stops the server with the file named, rather than
starting with a "New user" that is not the one you wrote.

```yaml
# staff.template.yaml
name: staff                      # lower-case letters, digits, dashes
title: Staff member              # shown as "New staff member"
description: An employee with a login and a home on the file server.
view: users                      # users, groups or organizationalUnits
parent: ou=people,dc=example,dc=org   # optional default for "Create under"
rdn: uid                         # the new entry is uid=<value>,<parent>
objectClasses: [inetOrgPerson, posixAccount, shadowAccount]

fields:                          # what the person types; variables, not attributes
  - name: uid
    label: User name
    required: true
  - name: givenName
    label: First name
  - name: sn
    label: Last name
    required: true
  - name: gidNumber
    label: Primary group ID
    required: true
    kind: number                 # text (default), number or dn
    default: "5000"

attributes:                      # what the entry gets; {name} is a field or an allocated number
  uid: ["{uid}"]
  givenName: ["{givenName}"]
  sn: ["{sn}"]
  cn: ["{givenName} {sn}"]
  gidNumber: ["{gidNumber}"]
  homeDirectory: ["/srv/home/{uid}"]
  loginShell: ["/bin/bash"]

allocate:                        # the next free number, found when rendered
  uidNumber: {from: 50000, to: 59999}
  # base: ou=people,dc=example,dc=org   # where to look; default every naming context
```

- **A field is a variable.** It reaches the entry only through an attribute that
  names it, so a reviewer of the file sees exactly what each typed value
  becomes.
- **A blank optional field drops the value**, and an attribute left with no
  values is left out. Spaces are collapsed, so `{givenName} {sn}` with no first
  name is `Doe`.
- **The schema is checked before the template is offered.** Every class must be
  defined, there must be exactly one structural class, every attribute the
  classes require must always be set (by a constant, a required field or an
  allocated number), and nothing may be set that the classes do not permit. A
  file template that fails is listed with the reasons and cannot be chosen.

## How the next free number is found

When a template is rendered, Alder searches each naming context (or the
template's `base`) for entries holding the attribute, reads every value, and
takes **one more than the highest within the range**, or the start of the range
when none is in use. Not the first gap: a gap is often the number of someone who
left, and giving it to someone new gives them the old account's files.

It is refused, with `409`, rather than guessed when:

- every number in the range is taken;
- the server stopped the search before every entry was read (a size limit on
  the bind) -- bind as an account with no limit, or set a narrower `base`;
- part of the tree is a referral to another server;
- more than 500,000 entries hold the attribute under one base.

**The number is a suggestion, not a reservation.** Nothing is stored between
rendering and applying. Two people who render at the same moment are given the
same number, and the second add plans and applies like any other. If your
directory must refuse a duplicate, turn on its own check: OpenLDAP's `unique`
overlay, or 389 Directory Server's attribute uniqueness plugin. Alder does not
keep a counter in the directory, because that would be a write nobody reviewed.

## API

`GET /api/v1/templates` lists the templates with `usable` and `problems` for
this server. `POST /api/v1/templates/render` with `{template, parent, values}`
returns `{change, allocated}`; the change goes to `POST /plan` like any other.
See `api/openapi.yaml`.
