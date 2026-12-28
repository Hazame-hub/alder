# Plans

A plan answers one question before anything is written:

> Given this proposed change and the directory as it is now, what would Alder
> actually do?

It is available as `POST /api/v1/plan`, and from a shell as `alder plan` and
`alder apply`, which call it and apply with its tokens exactly as the interface
does (see [CLI.md](CLI.md)). In the interface every write goes
through one: the confirmation dialog plans the single change it was handed — an
entry edit, a creation, a rename or move, a deletion, a password, a membership,
a schema definition, a configuration setting — and the changeset and the import
panel plan whole sets and documents. This document is the reference for what a
plan means. `api/openapi.yaml` is the reference for its shape.

---

## What goes in

Exactly one of:

- **`changes`** — change requests, the same objects `POST /changeset/apply`
  takes. Each is an **exact** operation. With `reconcile: true`, an `add` is read
  as desired state instead (the 1.4 behaviour, unchanged).
- **`ldif`** — an LDIF document, read according to `mode`.

### `mode: changes` (the default)

Every record is the exact operation it states.

| Record | Planned as |
|---|---|
| no `changetype` (a content record) | an `add` — what `ldapadd` does with it |
| `changetype: add` | an `add` |
| `changetype: modify` | the modifications as written |
| `changetype: delete` | a `delete` |
| `changetype: modrdn` / `moddn` | a `rename` |

An exact operation is checked against the directory and classified, and **never
rewritten**. An `add` of an entry that already exists is a conflict
(`entry_exists`), not a modification nobody asked for.

### `mode: desired`

The document is the state entries should be in.

- Only **content records** — no `changetype` — are accepted. A record with a
  `changetype` is refused with `400 ldif_mode_mismatch`, listing every such
  record in `affected`. A document that mixes "this entry looks like this" with
  "do this" has no single meaning, and Alder does not pick one.
- Each record is **reconciled** against the entry that is there:
  - absent → an `add` of the record;
  - present and already holding every value the record names → `unchanged`;
  - present and differing → a `modify` that replaces the attributes the record
    names and **leaves every other attribute alone**.
- Attributes the directory owns (operational or `NO-USER-MODIFICATION`) are left
  out of the reconciled modification and listed in `skippedAttributes`.

### What absence means

**Nothing.** An entry the document does not mention is not planned, and is never
deleted. There is no mode in which absence from a document means deletion. A
deletion is always an explicit `changetype: delete` record or an explicit
`delete` change.

### What is refused outright

- LDIF that does not parse, with the line in `detail`.
- `attr:< url` references and LDAP controls, as they are on import.
- More records than a changeset may hold.
- Neither or both of `changes` and `ldif`.

---

## What comes out

### `action` — what each change would do

| Action | Applies | Meaning |
|---|---|---|
| `add` | yes | creates an entry that is not there |
| `modify` | yes | changes an entry that is |
| `delete` | yes | removes a leaf entry |
| `rename` | yes | renames or moves an entry |
| `set_password` | yes | an RFC 3062 password change; never `unchanged`, because a directory cannot be asked whether a password is already the one being set |
| `unchanged` | no | the entry already holds what the change describes |
| `conflict` | no | the directory would refuse it as things stand |
| `invalid` | no | the schema forbids it whatever the state |

`action` and `problem.code` are stable identifiers. `reason` is prose for a
person and may be reworded in any release.

**"Already holds" is asked the way the directory asks it.** For a
modification's `add` and `delete`, a value is held when the entry has one equal
to it under the attribute's equality rule, for the rules Alder models beyond
doubt: `distinguishedNameMatch`, `uniqueMemberMatch`, `caseIgnoreMatch`,
`caseIgnoreIA5Match` and `caseIgnoreListMatch` (names compared as names; case
folded; leading, trailing and repeated spaces not significant). For
`uniqueMemberMatch` the optional `#'…'B` UID is compared exactly as written, so
a bare name and the same name with a UID, or with another UID, stay different
values. So adding `Platform` where `platform` is stored is `unchanged`,
as the directory would refuse it as a value it holds, and deleting `Platform`
is a `modify`, as the directory would remove `platform`. Every other rule, an
attribute the schema does not define, and a `replace` compare bytes: a
replacement that only changes case is a correction somebody meant.

### `problem.code` — why a change would not apply

State conflicts (`conflict`), which may resolve when the directory changes:

| Code | When |
|---|---|
| `entry_missing` | a modify, rename or password change of an entry that does not exist |
| `entry_exists` | an exact add of an entry that does |
| `has_children` | a delete of an entry that is not a leaf |
| `rename_target_exists` | a rename onto a name that is taken |
| `expected_state_differs` | the entry no longer holds what the change's `expect` requires; for a compensation from a recovery bundle, the directory has drifted since the original apply (1.9) |
| `dependency_required` | a schema change adds a definition that names another which neither the live schema nor an earlier change in the set defines (1.10) |
| `referenced_by_schema` | a schema change removes a definition the schema, less what the set removes, still names (1.10) |

Schema violations (`invalid`), which will not resolve by waiting:

| Code | When |
|---|---|
| `object_class_undefined` | an object class the schema does not define |
| `attribute_undefined` | an attribute type the schema does not define |
| `attribute_not_permitted` | no object class on the entry permits the attribute |
| `single_value_violation` | a single-valued attribute would hold more than one value |
| `missing_required_attribute` | an add omits an attribute its classes require, or a modify leaves one with no value |

Only rules the schema states outright are checked, and they are checked against
the operation that would actually run. A false positive here would withhold a
change the directory would have accepted, so anything that depends on server
behaviour is left for the directory to refuse:

- the RDN's own attribute counts as present in an add, because some servers add
  it from the name;
- operational attributes are not judged against the entry's classes —
  `nsAccountLock` and `pwdAccountLockedTime` are settable and appear in no `MAY`
  list;
- when no object classes are visible — a delegated bind the access rules forbid
  to read `objectClass` — permission and required-attribute rules are not applied
  at all.

The same rules are available as a pure function, `plan.SchemaProblem`, for the
one caller that has to judge content without planning it: a migration preflight
(1.12, [PREFLIGHT.md](PREFLIGHT.md)) asks whether an entry would be accepted,
and issues no baseline to find out. A preflight is not a plan and produces
nothing a plan reads.

A set that changes the schema is judged against the schema **as the set would
leave it** (1.11). A change that uses an object class or an attribute type an
earlier change in the same set adds is second, not invalid; a change that uses
one an earlier change removes is invalid, which is what the directory would say
too. Only a change that would actually run counts: a schema change the plan
refuses — as a conflict, as invalid, or as a no-op — changes nothing for the
changes that follow it, so a removal that is refused leaves the definition in
place for them. The view is built by parsing each definition, not by trusting
its text, so a definition the parser cannot read changes nothing and is left for
the directory to judge.

A plan in which every item is `unchanged` is a successful answer, not an error.

### `record`, `preview` and `baseline`

For every item that applies, the plan returns:

- **`record`** — the exact operation, as a change request. For a reconciled
  change this is the modification that would run, not the add that was sent.
- **`preview`** — the same exact LDIF and Ansible the confirmation dialog shows,
  rendered from that record.
- **`baseline`** — a token binding that operation and the state it was planned
  against.

### `recovery`

For an item that would apply something, how recoverable the change would be if
it is applied with a recovery bundle requested: `exact`, `partial` or
`unavailable`, with `reasons` when it is not exact. `exact` means the
ordinary directory data the change touches can be restored: not timestamps,
server-generated identifiers, replication metadata or attributes the bind cannot
read. It is an assessment made before anything runs, from the operation alone. The bundle made at apply is
derived from the entry as it was then, and says more -- whether a deleted entry
held a password, for instance. See [RECOVERY.md](RECOVERY.md). Added in 1.9.

For a `schema` or `config` item, recovery depends on what the item does. A
modification of a configuration entry is compensated setting by setting, from
the values the server stored before; a schema modification is compensated one
definition at a time, and is `partial` when it adds or changes a definition
entries may now use. Creating, removing or renaming a configuration entry is
`unavailable`. See
[RECOVERY.md](RECOVERY.md#the-schema-and-the-configuration). Since 1.38.

### `impact`

Facts, not a risk score.

- **`kind`** on each item, and **`impact.kinds`** in total: `schema` (the
  server's schema entries, where a write changes what every entry may hold),
  `config` (the server's own configuration tree -- since 1.13 a configuration
  comparison can propose one of these; see
  [CONFIG-SNAPSHOTS.md](CONFIG-SNAPSHOTS.md)), or `data`. Decided from the
  locations the server announces — `subschemaSubentry`, the configuration
  context, the schema write targets — never from what a DN looks like. On a
  server that keeps its schema inside its configuration, a schema entry is
  reported as `schema`.
- **`membership`** on each item, and **`impact.membership`** in total: what a
  change does to `member`, `uniqueMember`, `memberUid` and `memberURL`. Computed
  by replaying the change's modifications in order over the values the entry
  holds, so an add and a delete of the same member is no change. Member DNs are
  compared as DNs. Deleting a group reports every membership it held as removed.
- **`references`** on each deletion and rename, and **`impact.references`** in
  total: the entries that name the affected DN through `member`, `uniqueMember`,
  `owner`, `manager`, `seeAlso`, `roleOccupant` or `secretary`, by attribute, and
  how many the plan would leave **dangling** — not held by an entry the plan
  also deletes, and not removed from that attribute by another change in the
  same plan.
- **`subtrees`** — deletions grouped under the topmost deleted entry, so a
  subtree deletion of four hundred entries reads as one branch of four hundred,
  not as the entry at the top. Only branches of more than one entry are listed.

#### Limits of impact analysis

- **Reference search runs as the session's own bind.** An entry the access rules
  hide is absent from the answer exactly as one that does not exist is. There is
  no operation that reports "your search would have matched something you may
  not see", so this cannot be detected — only stated.
- It covers the reference attributes the connected server defines, in the
  naming context the affected entry is in. References from the configuration
  tree, or to entries outside every naming context, are not searched.
- Each search is bounded. `impact.references.truncated` says when a bound was
  reached, and there may then be more references than counted.
- A plan that deletes or renames more than 2,000 entries does not search at all:
  `impact.references.analysed` is `false` with a `reason`, and no count is
  offered in place of one.
- Membership is reported for the four attributes above only. Other attributes
  are not treated as group semantics.

---

## Applying a plan

A client applies a plan by sending the planned changes to
`POST /changeset/apply` (or one to `POST /changes/apply`) with each change's
`baseline`. Items that apply nothing — `unchanged`, `conflict`, `invalid` — are
left out.

The confirmation dialog is the single-change case of exactly this. It plans
`{"changes": [change]}`, shows the item — what it does, its problems and impact,
and the LDIF and Ansible the server rendered from the plan — and applies the
change it reviewed to `POST /changes/apply` with the item's `baseline`. A change
that plans as `unchanged` offers nothing to apply; a `conflict` or `invalid` one
is shown and not offered.

- For an **exact** item, send the change as the client staged it. It is the
  operation the plan bound.
- For a **desired-state** item, send the plan's `record`: the planner rewrote
  it, and the rewritten operation exists only in the plan.

Before anything runs, the server re-reads every entry that has a baseline and
checks each one:

| The request… | Response |
|---|---|
| is the planned operation, and the directory still matches | applied |
| is not the operation its baseline was issued for | `400 plan_mismatch`, every such change in `affected`, nothing applied |
| is the planned operation, and the directory has moved | `409 conflict` with `cause: plan_stale`, every stale change in `affected`, nothing applied |

A stale plan keeps the `conflict` code 1.4 used, so a 1.4 client still works;
`cause` is the precise signal.

**A stale or mismatched plan is never replanned and applied on the caller's
behalf.** A plan the operator did not see is not the plan they confirmed. The
interface disables Apply and offers **Recompute plan**; applying is possible
again only once the new plan has been shown.

A baseline covers only the attributes the change depended on, so an unrelated
edit to the same entry does not make a plan stale. Baselines are meaningless to
any other Alder process and do not survive a restart. A change sent without a
baseline is applied exactly as it was before plans existed.

A change can carry `expect` (1.9): attributes its entry must hold exactly, and
optionally nothing else. A plan classifies a change whose entry does not hold it
as `conflict` with `expected_state_differs`. The attributes it names are bound
into the baseline, and the expectation is checked again at apply, so an
attribute added between the two is refused as `plan_stale`. A change with
`expect` and no baseline is refused: only a plan evaluates an expectation. This
is how a compensating change from a recovery bundle refuses to overwrite a
later change.

With `recovery: true` on `POST /changeset/apply`, or `?recovery=true` on
`POST /changes/apply`, the result carries a recovery bundle for the changes that
were applied. See [RECOVERY.md](RECOVERY.md).

### The check and the write

Checking a baseline and writing the change are two operations, and another
administrator's write can land between them — typically someone applying a
plan made from the same state. So the write carries its condition to the
directory, which evaluates it in the same operation:

- **Where the server advertises the LDAP Assertion control** (RFC 4528,
  `1.3.6.1.1.12`; OpenLDAP does), the check reads the entry's `entryCSN` in
  the same read, and the modify, delete or rename is sent exactly as reviewed
  with a critical assertion `(entryCSN=<that value>)`. Any change to the entry
  since moves it, and the server refuses the write with `assertionFailed`
  (122).
- **Where it does not, or returns no `entryCSN`** (389 Directory Server 3.1.2
  offers neither), a modify is sent self-checking: each replacement
  of an attribute whose values the check saw — and each removal of a whole
  attribute — is preceded, in the same modify, by a deletion of exactly those
  values. If somebody else has removed or changed any of them, the deletion
  fails with `noSuchAttribute` and nothing is written. If they are all there,
  the entry ends exactly as the reviewed change alone would leave it. Since
  2026-12-28 an **add of values to an attribute that already holds up to 16**
  is sent the same way: the held values deleted and added back with the new
  ones, which fails if any of them is gone and otherwise leaves exactly what
  the add alone would. A **delete** is preceded, right before it, by a modify
  that deletes every value it can name and adds it straight back (up to 256
  values, no naming or DN-valued attribute, no secret): it changes nothing
  but the entry's modification time, and an edit that removed or changed any
  of those values refuses it with `noSuchAttribute`, so the delete is not
  sent. Refused for another reason -- a bind that may delete and not modify --
  it proves nothing and the delete goes as before. A delete or a rename is
  refused by the directory once the entry is gone or moved (`noSuchObject`),
  and an add is refused when the entry exists. A delete's baseline binds
  every user attribute of the entry, so an edit landed after the plan makes
  it stale at the check.

A write the directory refuses that way is answered as the check before it
would have been: `409 conflict` with `cause: plan_stale`, nothing applied. An
assertion failure is stale by definition; for the other refusals the baseline
is checked once more, and only a baseline that no longer verifies makes the
refusal stale — the same refusal with the entry unmoved is the directory's own
error, reported as one. In a changeset, a write refused this way after earlier
changes have run is reported in its outcome (`failed`, error `conflict`,
`cause: plan_stale`), with the changes before it applied and the rest not
attempted; refused at the first change, it is the same `409` as the check.

The LDIF shown is the change the directory makes. The assertion is a
precondition, not part of the change, and its value is read at apply time. The
self-checking deletion names the values the baseline already binds, and it is
only ever added where the result, when it succeeds, is exactly the reviewed
change's. Neither is in the LDIF or the playbook, which stay the portable,
reviewable change that can be run elsewhere.

What is still not seen, on a server without the Assertion control:

- a value **added** to a multi-valued attribute whose existing values were
  left alone, or a value set on an attribute that was empty, between the check
  and a replacement of that attribute — there is nothing to delete that would
  fail, so the replacement replaces it, as the reviewed LDIF says. The same
  goes for an add of values: another add beside it is not seen, though both
  land and neither overwrites the other;
- an add of values to an attribute that held none, to one holding more than
  16, or to a DN-valued attribute (`member`, `uniqueMember`): it goes as
  planned. A delete and re-add of members would make 389 DS's memberOf plugin
  rewrite every member entry, a write on entries nobody reviewed; and an add
  never overwrites a concurrent edit, it only lands beside it;
- a replacement of an attribute that is part of the entry's name, has
  options, is a secret, has an equality rule outside the set both servers
  implement for every value (`caseIgnoreMatch`, `distinguishedNameMatch`,
  `integerMatch`, `octetStringMatch` and the like; not certificates), or
  holds more than 256 values — those go out as planned;
- an edit to an entry landing between the precheck and its **delete**, a
  round trip apart, or an edit the precheck cannot name: one to a DN-valued
  or naming attribute, to a secret, to an attribute past the 256 values it
  names, or one that only adds a value. Measured on the harness 389 DS before
  2026-12-25, two applies racing a modify against a delete of the same entry
  both succeeded in 8 of 10 trials; the 2026-12-25 final review measured 7 of
  10 with the whole-entry baseline. A **rename**'s baseline binds only the
  entry's existence, and an edit landing between its check and the rename is
  not seen;
- an entry of the schema or the configuration, which is never guarded on
  either kind of server.

Each of these is the window there was before, narrowed to the few
milliseconds between the check and the write. On a server with the control,
any change to the entry in that window refuses the write — including one to
an attribute the change does not depend on, which the check alone would have
let through. Planning again shows the same change and applies.

A planned delete binds its entry, not the entries below it. Before the first
change of a set runs, each container the set deletes is searched one level
down, and every child found there must be one an earlier change in the same
set deletes or moves away. A child added since the plan refuses the whole set
as `409 conflict`, `cause: plan_stale`, with nothing written; before this, the
set deleted the leaves and stopped at the container with
`notAllowedOnNonLeaf`, half a subtree gone.

That search runs once, and a child can still be added while the set is
deleting the leaves. So the set looks again as it runs: before it deletes or
moves a child of a container it deletes later -- before every child up to 32,
and about 32 times in all past that -- and right before the container's own
delete. A child that appeared stops the set there: `409 conflict`, `cause:
plan_stale` when nothing has run yet, or, after some changes have run, a
`failed` outcome with that cause whose message names the child and the
container. A container delete the directory still refuses with
`notAllowedOnNonLeaf` is reported the same way, naming what is below it.

What remains, honestly:

- **The last window.** A child added in the milliseconds between the last
  look and the container's delete is still caught only by the directory's
  refusal; the leaves before it are then gone. LDAP has no transaction across
  entries, and no control makes a child's delete conditional on its parent's
  state: an assertion is about the entry it is sent with, and adding a child
  does not move the parent's `entryCSN` on OpenLDAP. Measured on the harness
  OpenLDAP with 20 leaves and a child added 0 to 18 ms into the apply, two
  runs of ten trials: 7 to 9 refused before any write, the others stopped
  after one or two leaves, each naming the new child. Before, 2 of 10 tight races deleted all 20 leaves and
  stopped with a bare `notAllowedOnNonLeaf`.
- **Between looks.** Past 32 children a container is looked at about every
  thirty-second of its children, so up to that many leaves can be deleted
  after a child appears and before the set stops.
- **Deeper levels.** A container's looks happen while its own children are
  deleted; a child added to a grandparent while a deeper container is being
  emptied is seen when the set reaches the grandparent's children.
- **A stop is a stop.** What was deleted before it stays deleted. Ask for a
  recovery bundle with the apply to be able to put it back.

A second change to an entry an earlier change in the same set has already
written is sent without a guard: it was checked against the entry before the
set ran, and the set's own write would refuse it.

---

## Changes from a change package

A change package (1.11) is intent: what someone means to change, written so it
can be carried to another directory. It is never applied. Validating one against
a target prepares ordinary change requests for the changes that are ready here,
and those go to a plan like any other. See
[CHANGE-PACKAGES.md](CHANGE-PACKAGES.md).

- The plan is made in the target, from the target's own state. A package carries
  no baseline: a baseline is a MAC under a key that exists only in one server
  process, and it means nothing anywhere else.
- The same package planned against two directories gives two plans, because the
  directories differ. That is promotion: revalidation, not replay.
- A change the target already satisfies never reaches the plan, and nothing is
  written for it.

---

## Changes from a comparison

A comparison between the live directory (as source) and a snapshot (as target)
proposes, for each difference, the change requests that would move the
directory toward the snapshot. See [SNAPSHOTS.md](SNAPSHOTS.md). They are
inputs to a plan and nothing else. Nothing applies a comparison directly.

- The interface stages the differences an operator selects into the changeset,
  which plans them as ordinary **exact** changes. The planner reads the
  directory as it is at that moment, not as it was when the comparison ran. A
  change the directory has since made unnecessary plans as `unchanged`, and one
  it has made impossible plans as `conflict` or `invalid`.
- A deletion is proposed only by a complete comparison, is marked
  `destructive`, and is staged only when selected on its own. Once staged it is
  an ordinary `delete`, and its plan shows its impact.
- No proposal ever carries a sensitive value, because a snapshot has none to
  offer.

Schema differences (1.10) arrive the same way, as modifications of the schema
entry, and are planned the same way. The set is also read in order against the
live schema: a definition added before what it names exists is
`dependency_required`, and one removed while something still names it is
`referenced_by_schema`. Both are conflicts; the plan never reorders a set or
adds to it. See [SCHEMA-SNAPSHOTS.md](SCHEMA-SNAPSHOTS.md).

The end-to-end test captures a snapshot, changes the directory, compares,
stages every proposal including an explicit deletion, plans, applies with the
plan's baselines, and compares again. It must find no difference, and the
operations the directory received must be exactly the planned ones.

---

## Passwords and other sensitive values

`userPassword` and the rest of the sensitive attribute list never appear in a
plan response, a preview, or an apply response:

- in `record`, a sensitive value is replaced by its length alone
  (`{"size": 42}`);
- in `preview`, it is rendered as `withheld (42 bytes)`;
- a `set_password` change never returns the password.

The baseline binds a secret — a `set_password` change's new password, or a
value of a sensitive attribute in an add or a modify — without carrying it. It
holds a keyed MAC of the value under a key derived from the server's fingerprint
key and the session. A client applies the plan by supplying the value from its
own copy of the change, and a different value, even one of the same length, is
refused with `400 plan_mismatch`. Before 1.6 these were bound by shape alone and
a substituted password of the same length was not detected.

Why this is not a guessing oracle:

- the fingerprint key is 32 random bytes held only in the server's memory, so
  nothing can be computed from a token without the server;
- the key is also derived per session, so asking the server to plan guesses and
  comparing tokens only reproduces a token inside the session that planned it,
  and that session already holds the value it sent;
- a token never contains the value, or a plain digest of it.

A token that binds a secret therefore verifies only in the session that planned
it. The *state* half of a token still binds a sensitive attribute already in the
directory by value count alone: a password rotated underneath a plan that does
not change it is not reported as drift.

A value sent with a `size` and no content is refused rather than written: a
client that posts a withheld record straight back is told, instead of having an
empty password written in its place.

A desired-state change whose reconciled record carries a sensitive value can
only be applied by a client that still has the value — the interface stages
such documents through the import panel, whose records carry what the file
contained.
