# The command line

The `alder` binary that runs the web interface (`alder serve`) also has client
commands. The main ones:

| Command | What it does |
|---|---|
| `alder get`, `alder search` | Print one entry, or the entries a filter matches, as LDIF or JSON |
| `alder snapshot` | Capture a subtree as an Alder snapshot file |
| `alder diff` | Compare two snapshots, or a snapshot and the live directory |
| `alder plan` | Show what an LDIF document or a set of change requests would do |
| `alder apply` | Plan, show the plan, and apply exactly that plan |
| `alder project` | Start, check, format, plan and apply an Alder project against one of its environments |
| `alder package` | Create, read and validate change packages |
| `alder preflight` | Report what of a package or snapshot would carry across to a directory |
| `alder key`, `alder sign`, `alder verify` | Make keys, sign documents, and check signatures, all offline |
| `alder version` | Print this binary's version, and a server's |

They exist so that the workflow the web interface offers, from snapshot through
diff and plan to apply, can be run from a shell and from automation.

**Conventions every command follows.** `-o`/`--output` names the file a command
writes (`get`, `search`, `snapshot`, `replication`, `plan`, `project plan`,
`sign`, `key generate`, `package create`); for `snapshot`, `replication` and
`sign`, leaving it out writes to standard output when that is a pipe or a
file, and is refused at a terminal, while `get` and `search` write to
standard output without it.
Every command's `--help` ends with its exit status. `alder completion bash`
(or `zsh`, `fish`, `powershell`) prints a completion script; for bash,
`source <(alder completion bash)`.

---

## How it works

The client commands are clients of a **running Alder server**. They are not a
second implementation of anything:

```
alder snapshot | diff | plan | apply
        │   HTTPS, the same API the web interface uses
        ▼
alder serve  ──  Snapshot, Diff, Plan, Apply  ──  LDAP  ──  directory
```

A command that reads or writes a directory opens a session the way the
connection screen does, calls the endpoints the web interface calls, and closes
the session when it finishes, even when it is interrupted. Comparing two
snapshot files reads no directory, so it opens no session and needs no
directory credentials.

The client has no LDAP code. It does not compare values, derive changes or
write to a directory, and it reads LDIF and DNs only through the server's own
packages, to check an Alder project before anything is sent. A test fails the
build if the client ever links go-ldap, the driver or the server. **It uses the same server-side Snapshot, Diff,
Plan and Apply as the web interface**, and with `--json` it writes the server's
own response as it came -- except `get` and `search`, whose `--json` is a
compact entry model (see [`alder get`, `alder search`](#alder-get-alder-search)).

**It adds its own safety policy around them.** That policy is client-side, and
it is stricter than the web interface in three places:

- **Confirmation:** `apply` asks at a terminal, and elsewhere needs `--yes`.
- **Deletion:** `--yes` alone never deletes; a plan with deletions also needs
  `--allow-deletes`.
- **Pre-existing conflicts:** `apply` refuses a plan that already contains a
  conflict or an invalid change. The web interface's changeset can apply the
  applicable part of such a plan.

None of this is another way of executing changes. What `apply` does send goes to
the same endpoint, `POST /api/v1/changeset/apply`, with the same plan tokens the
web interface sends.

What the client adds is what a terminal needs:

- reading files and standard input;
- writing files atomically;
- asking before a write;
- exit codes a script can branch on.

`alder serve` is unchanged. The client commands are new subcommands beside it,
so every existing invocation, flag and `ALDER_*` variable of the server means
what it meant before. The container image still starts `alder serve` by
default.

---

## Installing

The client is part of the `alder` binary in every release archive: Linux, macOS
and Windows, on amd64 and arm64. There is nothing separate to install. The
container image has it too:

```sh
docker run --rm -e ALDER_BIND_PASSWORD ghcr.io/hazame-hub/alder:<version> version
```

---

## Connecting

Two things are named: the Alder server to ask, and the directory it should
connect to. The directory flags are exactly the connection screen's fields.

| Flag | Variable | Meaning |
|---|---|---|
| `--api-url` | `ALDER_API_URL` | The Alder server, such as `https://alder.example.com`. Required. `/api/v1` is added if it is not there. It must not contain a user name, password, query or fragment. |
| `--api-ca-file` | `ALDER_API_CA_FILE` | PEM certificates to verify the Alder server's HTTPS certificate with, instead of the system roots |
| `--timeout` | `ALDER_TIMEOUT` | Give up on the whole command after this long. Default `10m`; `0` waits indefinitely. |
| `--host` | `ALDER_HOST` | The directory's host, as the Alder server reaches it. Required for everything but comparing two snapshot files. |
| `--port` | `ALDER_PORT` | The directory's port. Default 636 for `ldaps`, 389 otherwise. |
| `--tls` | `ALDER_TLS` | `ldaps` (default), `starttls` or `plaintext`. The server refuses plaintext unless it was started with `--i-know-this-is-insecure`. |
| `--ca-file` | `ALDER_CA_FILE` | PEM certificates to verify the directory's certificate with. The file goes to Alder with the connection, so it must hold certificates and nothing else (comment lines are allowed): anything else is refused before a request is sent, and only the certificates are sent. |
| `--server-name` | `ALDER_SERVER_NAME` | The name to check the directory's certificate against, when it is not `--host` |
| `--insecure-skip-verify` | — | Do not verify the directory's certificate. The session is marked unverified. |
| `--bind-dn` | `ALDER_BIND_DN` | The DN to bind as. Omit it for an anonymous bind. |
| `--bind-password-file` | `ALDER_BIND_PASSWORD_FILE` | See [Passwords](#passwords) |
| `--bind-password-stdin` | — | See [Passwords](#passwords) |
| `--config-bind-dn` | `ALDER_CONFIG_BIND_DN` | A second identity, used only for the server's configuration tree |
| `--config-bind-password-file` | `ALDER_CONFIG_BIND_PASSWORD_FILE` | Its password |

**Precedence is flag, then environment, then default**, the same rule as
`alder serve`. A variable is the flag name upper-cased, with dashes as
underscores, behind `ALDER_`.

Only the flags in this table read the environment. **These are deliberately
command-line only:**

- anything that confirms or widens a write: `--yes`, `--allow-deletes`,
  `--force`;
- anything that decides what a command operates on: `--base`, `--output`,
  `--mode`, `--stage`;
- `--insecure-skip-verify` and `--bind-password-stdin`.

An inherited environment must never confirm an apply nobody typed.

There is no configuration file, and nothing is stored between runs: every
command connects, works and disconnects. An Alder project's `alder.yaml` is not
one: it is an input you keep in a repository, read like any other document,
and it supplies connection settings only to `alder project`.

If `--api-url` is plain `http://` to another machine, the client warns on
standard error, because the bind password would cross the network unencrypted.
It never follows a redirect, because a redirected request could carry the
password somewhere else.

---

## Passwords

**A password is never a flag value.** A flag's value ends up in shell history,
in the process list every user on the machine can read, and in the log of any
CI job that echoes its commands. There is no `--password`.

A bind password comes from exactly one of these, in this order:

1. `--bind-password-file PATH`: the first line of the file, without its line
   ending, so a file saved on Windows works. Keep the file readable only by you.
2. `--bind-password-stdin`: the first line of standard input. It cannot be
   combined with a document read from standard input (`-`); that is refused
   before anything is read.
3. `ALDER_BIND_PASSWORD`: the usual choice for CI, from the CI system's secret
   store.
4. The terminal. With none of the above, and standard input a terminal, the
   client asks on standard error -- `Password for cn=admin,dc=example,dc=com: `
   -- and reads the answer without echoing it. Ctrl+C at the question ends the
   command and gives the terminal its echo back; `--timeout` counts the time
   spent answering.

The client asks only at a terminal. When standard input is a pipe, a file or
`/dev/null`, as in CI, a password given nowhere fails at once with exit 7, and
the message names the sources above. Nor does it ask when standard input is the
input document (`plan -`): that input was read already, so the error says so.
`apply` asks its confirmation on the same terminal after the password.

An empty password is refused, typed or read: many servers treat a simple bind
with an empty password as an anonymous bind that succeeds. The configuration
identity reads `--config-bind-password-file` or `ALDER_CONFIG_BIND_PASSWORD`,
and is asked for at a terminal the same way, with its own DN. A project's
environment reads the variable or file it names (see
[`alder project`](#alder-project)), and at a terminal asks in their absence too.

The password goes to the Alder server in the session request, as it does from
the connection screen. It is never printed, never written to a file and never
logged. The client has no verbose or tracing mode that could print a request
body.

---

## Standard input, standard output, files

- **`-` means standard input** for a document, and standard output for
  `--output` (`snapshot`, `replication`, `sign`, `package create`, `get`,
  `search`). It means the same thing everywhere.
- **Standard input can be read once.** Two uses of it in one command, such as
  `diff - -` or `plan - --bind-password-stdin`, are refused before anything is
  read.
- **Standard output carries data only.** That means the snapshot, the JSON
  document, or the human report the command exists to print. Warnings, progress,
  questions and errors go to standard error, so `alder diff ... --json > diff.json`
  holds exactly one JSON document.
- **Files are written atomically.** Content goes to a temporary `.partial` file
  beside the destination, is synced, and takes the destination's name only when
  complete. A snapshot is also checked to be one whole JSON document before it
  is named. An interrupted command leaves no file under the name you asked for.
- **An existing file is never replaced without `--force`.** With `--force` it is
  replaced atomically. New files are created readable only by their owner on
  Unix. Directory data is not something to share by default.

---

## Exit codes

The client commands exit with one of these. They are part of the 1.x
compatibility promise.

| Code | Meaning |
|---|---|
| 0 | Done. For `diff`, complete with no differences. For `replication compare`, in step. For `apply`, applied, or nothing to apply. For `plan` and `project plan` with `--detailed-exitcode`, nothing to change. |
| 1 | `diff`: complete, and there are differences. `replication compare`: one server is behind, or each holds changes the other lacks. `preflight`: compatible once the listed prerequisites are done. `project fmt --check`: some file is not in canonical form |
| 2 | `diff`: incomplete, because something could not be seen. This wins over 1. `replication compare`: incomplete, or the two records cannot be compared; this wins over 1 too. `preflight`: incomplete. `plan` and `project plan` with `--detailed-exitcode`: changes pending |
| 3 | A change cannot be applied as written (a conflict or a schema violation), or a selected difference offers no change. This wins over 1 and 2. `preflight`: incompatible. `project`: the project is not valid. Nothing was written. |
| 4 | The plan no longer holds: the directory changed after it was made (`plan_stale`), or the operations sent are not the ones planned (`plan_mismatch`). Nothing was written. |
| 5 | Not confirmed: declined, or no confirmation could be given. Nothing was written. |
| 6 | `apply` stopped after writing some of its changes |
| 7 | The command line was wrong, including an unknown command or flag, or an input it gives that does not parse: a DN or filter that is not one, an LDIF that does not parse, a file that is not the JSON document it should be (Alder's `bad_request`, `ldif_mode_mismatch`, `snapshot_invalid`, `package_invalid` and `recovery_invalid` among them). Nothing was written. |
| 8 | Anything else. Alder or the directory refused, a server could not be reached, a file could not be read or written, a document's checksum or signature does not match, or Alder hit an internal error, which it reports as one rather than crashing with the Go runtime's exit 2. |

The numbers follow the tools they answer the same question as: `diff` follows
diff(1), where 1 is "they differ", and `plan --detailed-exitcode` follows
`terraform plan -detailed-exitcode`, where 2 is "changes pending".

---

## JSON output

These take `--json`: `get`, `search`, `diff`, `plan`, `apply`, `preflight`,
`verify`, `sign`, `version`, `package inspect`, `package validate`,
`replication compare`, `indexes advise`, and every `project` subcommand
(`validate`, `plan`, `apply`, `fmt`, `search`). **JSON is the automation
contract; the human output is not.** The human output may be reworded in any
release.

| Command | Standard output with `--json` |
|---|---|
| `get` | One entry: `{"dn": …, "attributes": {NAME: [VALUE, …]}, "base64": [NAME, …], "withheld": [NAME, …]}` (see [below](#alder-get-alder-search)) |
| `search` | An array of entries, each as `get` writes one |
| `diff` | Alder's comparison, exactly as `POST /api/v1/diff` returns it |
| `plan` | Alder's plan, exactly as `POST /api/v1/plan` returns it |
| `apply` | `{"plan": <the plan>, "result": <POST /api/v1/changeset/apply's result>, "error": …, "recoveryFile": …}`, each present when there is one |
| `version` | `{"client": {"version": …}, "server": <GET /api/v1/source>}` |
| `project validate` | `{"valid": true, "file", "entries", "managed": [BASE, …], "environments": […], "searches": […], "rebase": [{"environment", "from", "to"}]}` |
| `project fmt` | `{"files": N, "changed": [FILE, …], "written": BOOL}`: the files rewritten, or with `--check` not canonical |
| `project plan`, `project apply`, `project search` | As [`alder project`](#alder-project) describes |
| the others | As each command's section describes |

The shapes are the API's, documented in `api/openapi.yaml`. When a command fails
after its command line was accepted, standard output holds `{"error": …}`
instead:

- **Alder's own error object, verbatim**, when Alder refused. Its `error` code
  (`conflict`, `plan_mismatch`, `snapshot_checksum_mismatch`, …), `cause`,
  `detail` and `affected` are all kept.
- **`{"error": <code>, "message": …, "origin": "cli"}`** when the client refused
  by itself. The client's codes are:
  - usage and input: `usage`, `input`, `input_too_large`, `snapshot_not_json`,
    `changes_invalid`, `request_too_large`;
  - files: `output`, `output_exists`, `incomplete_snapshot`, `recovery_missing`,
    `recovery_invalid`, `recovery_not_written`;
  - reaching the server: `unreachable`, `interrupted`, `timeout`,
    `unsupported_server`, `busy`, `unexpected_response`, `no_session`;
  - confirming and applying: `confirmation_required`, `declined`,
    `deletes_not_allowed`, `plan_not_applicable`, `partially_applied`,
    `apply_refused`, `outcome_unknown`, `origin_mismatch`;
  - selecting differences: `selection_not_found`, `selection_not_applicable`,
    `selection_blocked`, `deletion_not_selected`, `not_a_deletion`;
  - reading: `not_found` (no entry at the DN or base), `incomplete_export`,
    `incomplete_search`;
  - a server started with `--read-only`: `read_only`;
  - projects: `project_invalid`, whose document also carries `problems`, each
    `{"file", "line", "message"}`.

JSON output never contains terminal formatting. The client prints no colour at
all.

---

## `alder get`, `alder search`

```sh
alder get uid=alice,ou=people,dc=example,dc=com
alder get uid=alice,ou=people,dc=example,dc=com --attributes cn,mail --json | jq -r '.attributes.mail[0]'
alder search '(objectClass=groupOfNames)' --base dc=example,dc=com --attributes cn,member
alder search '(uid=a*)' --base ou=people,dc=example,dc=com --scope one --json -o people.json
```

Since 1.44. The ad-hoc reads, through a running Alder server like every other
directory command. They read what the web interface's export reads
(`GET /export/ldif`), or with `--json` what its search reads (`POST /search`).

- **`alder get DN`** prints one entry. No entry at DN exits 3 (`not_found`).
- **`alder search FILTER --base DN`** prints the entries an RFC 4515 filter
  matches below `--base`. `--scope` is `sub` (default), `one` or `base`;
  `--limit` is 1 to 10,000 (default 1,000), and a search that stopped at it
  says so on standard error. A search that matches nothing below a base that
  exists exits 0 and says so on standard error; **a base that does not exist
  exits 3** (`not_found`), the same on OpenLDAP and 389 DS, which answer it
  differently.
- **The LDIF is plain**: the records and nothing else, no `version:` line and
  no comments, so it pipes to `grep` and reads like `ldapsearch -LLL`. Each
  entry lists `objectClass` first, then the attributes named in `--attributes`
  in the order given, then the rest by name -- the same order whichever server
  answered. `--comments` writes instead exactly what the web interface's export
  writes, its header and trailer included.
- **`--json`** writes a compact entry model, not the web interface's display
  model: `{"dn": …, "attributes": {"cn": ["Alice"], …}}`. Each attribute is an
  array of strings; an attribute whose values are not text (a photo, a
  certificate) has every value in base64 and is named in `"base64"`; an
  attribute whose values were withheld is named in `"withheld"`. `get` writes
  one object, `search` an array (`[]` when nothing matched).
- `--attributes cn,mail` asks for those attributes only; `get` says on standard
  error which of them the entry does not have. Sensitive attributes are never
  asked for, and never written.
- **`-o FILE`** writes to a file instead of standard output, atomically and
  readable only by its owner, and says on standard error how many entries it
  wrote; `--force` replaces an existing file. A search that matches nothing
  writes no file.
- `--base`, `--scope`, `--attributes`, `--limit`, `--json`, `--comments`,
  `--output` and `--force` are never read from `ALDER_*`.

`alder project search` is unchanged: its LDIF is the export byte for byte, and
its `--json` the array `POST /search` returns, because those are what a
committed result is compared with.

---

## `alder snapshot`

```sh
alder snapshot --base ou=people,dc=example,dc=com --output people.snapshot.json
alder snapshot --base dc=example,dc=com --scope one --filter '(objectClass=organizationalUnit)' --output - > ous.json
```

The output is the Alder snapshot, version 1, exactly as the server produced it:
the same document the web interface downloads, byte for byte. See
[SNAPSHOTS.md](SNAPSHOTS.md) for the format.

- `--scope` is `sub` (the default), `one` or `base`.
- `--filter` narrows the entries; `--operational` also captures operational
  attributes.
- **Sensitive attributes are recorded as a count of values**, never a value or a
  hash.
- The server's limits apply: at most 50,000 entries, a base under the schema or
  configuration tree is refused, and a capture that cannot read the whole
  subtree fails rather than writing part of it.

`-o`/`--output` is a path, or `-` for standard output. Without it the snapshot
goes to standard output when that is a pipe or a file (`alder snapshot --base
... > s.json`), and the command refuses at a terminal. On success the client
prints one line to standard error, with the entry count and checksum.

### The schema

```sh
alder snapshot --kind schema --output schema.json
```

`--kind schema` (1.10) captures the schema the server publishes instead of a
subtree: attribute types and object classes for comparison, syntaxes, matching
rules and the rest as context. It takes no `--base`, `--scope`, `--filter` or
`--operational`. The line on standard error gives the subschema entry, the
counts, whether the capture is complete, and the checksum. See
[SCHEMA-SNAPSHOTS.md](SCHEMA-SNAPSHOTS.md).

### The configuration

```sh
alder snapshot --kind config --output config.json
```

`--kind config` (1.13) captures the server's own configuration: its settings,
the databases, overlays, backends and plugins they belong to, and whether each
is one Alder can change. Secrets are withheld -- recorded as present and
counted, never as a value -- runtime counters are not configuration and are left
out, and schema definitions have their own kind.

It takes no `--base`, `--scope`, `--filter` or `--operational`: a configuration
is one tree, the server's own, and there is nothing to narrow. The line on
standard error names the provider, the root, the counts, how many values were
withheld, whether the capture is complete, and the checksum:

```
Captured the openldap configuration at cn=config (88 settings in 6 resources, 2 withheld; complete) to config.json, sha256:...
```

A session that cannot read the configuration tree, or a server Alder has no
configuration model for, is told so (`config_model_unavailable`) rather than
given an empty configuration. See
[CONFIG-SNAPSHOTS.md](CONFIG-SNAPSHOTS.md).

---

## `alder diff`

```sh
alder diff before.json after.json
alder diff baseline.json @live
alder diff @live baseline.json --json > drift.json
cat baseline.json | alder diff - @live
```

Each side is a snapshot file, `-` for a snapshot on standard input, or `@live`
for the directory as it is now. A file really named `@live` is `./@live`.

**The direction is always SOURCE → TARGET.**

- `added` means in TARGET and not in SOURCE.
- `removed` means in SOURCE and not in TARGET.

`alder diff baseline.json @live` answers "what has happened since the
baseline". `alder diff @live baseline.json` answers "what would bring the
directory back to the baseline", and is the direction from which changes can
be derived.

- **The live side matches the snapshot by default.** It uses the snapshot's
  base, scope, filter and operational setting unless `--base`, `--scope`,
  `--filter` or `--operational` say otherwise.
- **Snapshots are sent as their exact bytes.** The server, not the client,
  decides whether a file is a valid snapshot, so a snapshot edited after
  capture, or carrying a field version 1 does not know, is refused just as the
  web interface refuses it. A file that is not a single JSON object is refused
  before it is sent.
- **The comparison must fit in one 16 MB request**, which is the server's limit
  and is checked before sending.
- **Two snapshot files need only `--api-url`.** The server compares them without
  a directory session, so no directory flags, bind DN or password are needed;
  any given are ignored. A comparison with `@live` needs the directory flags.
  A server before 1.8 needs a session even for two snapshots. Against one, give
  the directory flags and the comparison is made again with a session.

The human report prints:

1. the two sides;
2. the counts;
3. any reason the comparison is incomplete;
4. every difference, with removed values as `-` and added values as `+`.

Unchanged entries appear only with `--include-unchanged`; `--summary` prints
the counts alone. Sensitive attributes show how many values changed, never a
value. Directory text that could act on a terminal (escape sequences,
bidirectional overrides) is shown escaped.

### From a difference to a change

With `@live` as SOURCE, each difference Alder can undo carries the change
requests it derived. Select them by DN, as the report prints it:

```sh
alder diff @live baseline.json \
  --stage uid=alice,ou=people,dc=example,dc=com \
  --stage-deletion uid=mallory,ou=people,dc=example,dc=com \
  --changes-out restore.json

alder plan  --changes restore.json
alder apply --changes restore.json --yes --allow-deletes
```

- **Nothing is selected by default,** and there is no wildcard.
- **A deletion can only be selected with `--stage-deletion`.** The same DN given
  to `--stage` is refused.
- **A difference Alder offers no change for is refused**, not skipped, whether
  it is unknown or blocked. That includes any deletion in an incomplete
  comparison, which the server never derives.
- **Selected changes are ordinary change requests.** They go through plan and
  apply like any other, and the directory is re-read when they are planned.

### Comparing schema

```sh
alder diff openldap-schema.json 389ds-schema.json --summary
alder diff @live schema.json
alder diff @live schema.json \
  --stage 1.3.6.1.4.1.99999.1.9 --stage objectClass:1.3.6.1.4.1.99999.2.9 \
  --changes-out schema-changes.json
```

A schema snapshot compares with another schema snapshot, or with `@live`, which
then reads the published schema whole. `--base`, `--scope`, `--filter` and
`--operational` do not apply, and a schema snapshot is never compared with a
data snapshot. Two schema files need only `--api-url`, as for data.

- **The report is by definition:** counts for attribute types and object
  classes, then each difference by OID and NAME, with each changed field as
  `-` and `+`, its category (`core`, `description` or `extension`) and any
  problem.
- **A difference only in `X-` extensions is `metadata_only`.** It is reported
  and never counts toward exit status 1.
- **Differences are selected by OID,** or as `attributeType:OID` or
  `objectClass:OID` where the same OID names both. A NAME is not accepted: the
  OID is the identity.
- **A removal is selected only with `--stage-deletion`.**
- **A change that needs another is refused** (`dependency_required`) unless the
  other is selected too. Nothing is added for you.
- **Changes are written in dependency order,** the order Alder returned, not the
  order they were named in.
- `--schema-target DN` names the schema entry an added definition is written to,
  where the server keeps schema in several; without it such additions are not
  offered.

### Comparing configuration

```sh
alder diff before-config.json after-config.json
alder diff @live config.json
alder diff @live config.json --stage olcIdleTimeout --changes-out config-changes.json
```

A configuration snapshot compares with another configuration snapshot of the
**same server software**, or with `@live`. `--base`, `--scope`, `--filter` and
`--operational` do not apply, and a configuration is never compared with data
or with a schema.

- **The report is by setting:** counts, a table by section, then each
  difference with its section, key, resource and entry, the values as `-` and
  `+`, and one line saying whether Alder can change it.
- **Two providers are not compared.** Given an OpenLDAP configuration and a
  389 DS one, the command prints what each side holds and stops. Their settings
  are not the same settings, and every difference it could list would be an
  artefact.
- **A withheld value is never printed.** The line says `withheld`.
- **Differences are selected by the identifier `diff` prints**, or by the
  setting's key where that names only one difference.
- **Only a setting Alder already changes through a plan can be staged.**
  Anything else -- a secret, a setting the server maintains, a value nothing
  parses, a setting on one side only -- is refused by name rather than skipped
  silently.
- **An object is staged by the identifier `diff` prints**, the same as a
  setting: `--stage overlay:dc=alder,dc=test/memberof` creates it.
- **A removal needs `--stage-deletion`.** `--stage` on an object that would be
  removed is refused by name, and a setting has no deletion at all.

---

## `alder project`

```sh
alder project init --base ou=people,dc=example,dc=com --env dev --env prod
alder project validate
alder project validate --project path/to/directory
alder project plan --env dev
alder project plan --env prod --project path/to/alder.yaml --json
alder project apply --env dev
alder project apply --env prod --yes --recovery-out prod-recovery.json
alder project fmt
alder project fmt --check
alder project search
alder project search people/engineers --env dev
alder project search people/engineers --env prod --json
```

An Alder project is an `alder.yaml` naming the subtrees a repository is
responsible for, the LDIF files that describe them, and the environments it is
planned against. [PROJECT.md](PROJECT.md) is the specification.

`--project` names the project's directory or its `alder.yaml`; without it, the
current directory. Parent directories are not searched.

**`init`** starts a project and connects to nothing. It writes `alder.yaml`
and an example file in `ldif/` (named after the base, such as
`ldif/people.ldif`), creating the directory if needed, so `validate` passes
on the result. `--base DN` is the managed subtree (default
`ou=people,dc=example,dc=com`); the example file describes that entry when its
naming attribute is `ou`, `o` or `dc`, and is a commented example otherwise.
`--env NAME`, repeatable, names an environment (default `dev`) with a
placeholder `api-url`, `host` and `bind-dn` to edit and
`bind-password-env: ALDER_<NAME>_BIND_PASSWORD`; no password is written. An
existing `alder.yaml` or example file, or another `.ldif` file already in
`ldif/` (which the new `alder.yaml` would read), is refused with exit 7
unless `--force` is given; with `--force` and such a file, the project is
written and reported as not valid yet (exit 3). Exit 0 written, 7 usage, 8 a
file could not be written.

`--env` completes in the shell with the environments `alder.yaml` names (the
one `--project` names, or the current directory's), even when the project's
LDIF does not validate yet.

**`validate`** connects to nothing. It checks that `alder.yaml` is version 1
with no unknown keys and no password in it, that every glob matches, that every
file is LDIF of content records, that every entry is whole (it has its
`objectClass`), that every entry lies in its managed subtree,
that subtrees do not overlap, that no entry appears twice, and that no file
carries a secret -- `userPassword` and every other attribute Alder withholds
from an export. With a `suffix`, it checks that every managed base lies below
it and that each environment's own `suffix` is a DN, and lists each
environment that rebases (`environment dev: suffix dc=example,dc=com ->
dc=dev,dc=example,dc=com`). It lists every problem, with the file and line,
not only the first -- up to 100, then how many more there are. A project of
more than 2,000 entries, more than one plan covers, is refused before its
entries are compared (with any other problem already found, exit 3; alone,
exit 8). `project fmt` formats a project of any size. With `--json`, a valid
project writes `{"valid": true, …}` (see [JSON output](#json-output)), and an
invalid one the error document with every problem under `problems`. Exit 0
valid, 3 not valid, 8 a file could not be read or the project is too large to
plan.

**`plan --env NAME`** validates, connects with that environment's settings, and
plans the project's entries as desired state: `alder plan --mode desired` on
one document holding them all, in the order `alder.yaml` declares them. Nothing
is written, and an entry the project does not mention is never deleted.

Every environment manages the same entries under the same names, so a plan for
production reads exactly like one for development. The environment and the
directory are printed before the plan is requested, and at the top of the plan;
with `--json`, standard output is `{"environment": …, "host": …, "plan": <the
plan>, "unmanaged": […]}`.

An environment that names a `suffix` of its own holds the entries under it
([PROJECT.md](PROJECT.md), "An environment with its own suffix"). After
connecting, the client reads the directory's schema and moves every entry
name, every managed base, and every value of an attribute type with DN (or
Name And Optional UID) syntax from below the project's suffix to below the
environment's; nothing else is touched. Standard error says so before
anything is sent, the line under the environment says `Suffix FROM -> TO:`
with how many entries and values moved, and `--json` adds `"rebase":
{"from", "to", "entries", "values", "leftAsWritten": [{"dn", "attribute",
"reason"}]}`. Values that were not rewritten and may still name an entry below
the project's suffix, or that have DN syntax and do not parse, are named on
standard error, once for each entry,
attribute and reason, with the reason:

- `reads_as_dn`: the whole value is a DN below the suffix, of an attribute
  type without DN syntax (`description: uid=alice,ou=people,…`).
- `contains_dn`: a DN below the suffix appears inside the text of such a
  value -- an LDAP URL in `memberURL` or `labeledURI`, a `groupdn` or
  `userdn` in an `aci`. Text inside a value is never rewritten, so on a
  directory both environments share, it still names the project's entries.
  It is found by the suffix at the end of a DN (after a comma, a slash as in
  an LDAP URL, a quote, `=`, `(`, a line break or at the start of the value),
  ignoring ASCII case and spaces around commas and `=`. The value is read
  as written and again with percent encodings (`%2C`, `%3D`) and DN hex
  escapes (`\2C`) decoded, and the suffix's types may be written by long
  name or numeric OID (`domainComponent`, `0.9.2342.19200300.100.1.25`,
  `OID.`-prefixed) for the RFC 4519 naming types (`dc`, `o`, `ou`, `c`, `l`,
  `st`, `cn`, `uid`, `street`). Write such values in each environment's
  names, or keep that environment's suffix the project's.
- `not_a_dn`: a value of DN (or Name And Optional UID) syntax that does not
  parse as a DN. Sent as written, for the directory to judge.

None of these changes the plan or the exit status. The plan, the unmanaged report and `--detailed-exitcode` use
the rebased names. A project using an attribute type the schema does not
define is not planned for that environment (exit 3,
`project_not_rebasable`).

Connection settings come from the environment in `alder.yaml`, never from the
connection flags or their `ALDER_*` variables. A password comes from the
variable or file that environment names, or with neither set is asked for at a
terminal ([Passwords](#passwords)). `--env` and `--project` are command-
line only: `ALDER_ENV` is not read, because which directory a command acts on
is not something an inherited environment decides.

Below the plan, `project plan` lists the **unmanaged** entries: what the
directory holds in each managed subtree that no project file describes. They
are reported, never planned and never deleted. Each subtree is read whole with
the snapshot capture or not at all, so a subtree too large to capture, or one
the bind cannot read, is named on standard error as unreadable rather than
half listed, and the plan stands. `--summary` gives the counts and not the
names. With `--json` the document carries `unmanaged`: one object per managed
subtree with `base`, `entries` and, when it could not be read, `error`. The
report does not change the exit status.

Exit codes are `alder plan`'s, and 3 also when the project is not valid.
`--detailed-exitcode` works as it does for `alder plan` -- 0 nothing to
change, 2 changes pending, 3 some change cannot be applied -- which turns
"does this environment match the repository?" into one exit status a CI job
can branch on:

```sh
alder project plan --env prod --detailed-exitcode --summary
```

**`apply --env NAME`** makes the environment match the project. It validates,
connects, plans exactly as `project plan` does, shows the plan under the
environment and the directory, and asks -- naming both: *Apply 3 changes to
environment prod (ldap.example.com:636)?* -- before applying exactly the plan
it showed, with the baselines Alder issued for it. Everything after the plan is
`alder apply`'s own path, so its rules hold unchanged: anywhere a terminal
cannot be asked, nothing is applied without `--yes`; a plan with a change that
cannot be applied is refused whole (exit 3); a directory that moved since the
plan is refused whole (exit 4) and never planned again and applied unseen;
`--recovery-out FILE` writes a recovery bundle for what was applied. A plan
with nothing to change applies nothing and exits 0.

The plan is made and applied in one run, against one environment. Review with
`project plan` in a pull request; apply after merge, where the plan is made
again against the directory as it is then and shown before it is applied.

**Saved plans.** When what is reviewed must be what is applied -- a plan job,
then an approval, then an apply job -- save the plan and apply that file:

```sh
alder project plan  --env prod --output prod.plan.json
alder project apply --env prod --plan prod.plan.json --yes
```

`--output FILE` (`-o`; spelled `--out` before 1.44, which still works) saves the plan after showing it. The file holds no baseline,
which would stop applying the moment the Alder that issued it restarted: each
change is the plan's own record, and a modification carries the values of the
attributes it replaces as an `expect`, the precondition a recovery bundle's
changes carry. Before the file is written, its changes are planned once more
exactly as an apply will plan them, and it is written only if every one
applies and that plan is the one shown: each change the same action, with the
same effect on group membership. The expectations are read after the plan is
shown, so a directory edited in between is refused rather than written into
them; exit 4 when the directory moved meanwhile. A plan with a change that
cannot be applied is shown and not saved. The exit status is otherwise the
plan's, `--detailed-exitcode` included; an existing file is replaced only with
`--force`; with `--json` the document says `saved`.

`--plan FILE` applies that file instead of planning the project: its changes,
planned as they are written, shown, confirmed and applied with the baselines
of that plan. It is refused before connecting (exit 3) when the file was made
for another environment, against another `host:port`, binding as someone
else, with another `config-bind-dn` (or with one where it had none, or none
where it had one), with another suffix, or from project files that have changed since --
plan that version and review it -- with or without `--yes` and a terminal.
The file is read strictly: an unknown key, a key in another case or a key
given twice is refused (3). **Its changes are bound to the project**: once
connected, and before anything is planned, every change must be one the
project's desired state makes for this environment -- an add of an entry the
files describe (named exactly as the plan names it), with exactly the files'
attributes and values, or a `replace` of an attribute the files name on that
entry, to the values they give it, and never of one the directory keeps
(operational or `NO-USER-MODIFICATION`), which a project's plan skips -- and
every modification must expect each attribute it changes. Anything else is
refused (3). That guarantees nothing is written that the files do not say; it
does not prove the file is the one reviewed, since a file with changes left
out still applies the rest. Signing the file is what proves that. It is refused
whole (exit 4) when any of its changes no longer holds: an attribute it
replaces has changed, or an entry it adds now exists. Nothing is written; plan
again and review. The format is in
[proposals/saved-plans.md](proposals/saved-plans.md#the-file).

The file may be signed: `alder sign` wraps it, and `--trusted-keys PATH`
applies it only if one of those keys signed it (exit 3 for an unsigned plan
or a stranger's signature; 8 for a signature that does not match, with or
without the flag). It works exactly as for `alder apply --plan`, under
[A saved plan](#a-saved-plan), and is never read from `ALDER_*`.

Without a terminal and without `--yes`, `apply` plans, and refuses (exit 5)
if the plan has anything to apply; a directory that already matches exits 0.
`--yes`, like `--env`, `--project`, `--plan` and `--trusted-keys`,
is never read from the environment: an inherited `ALDER_YES` must not confirm
an apply nobody typed.
Exit codes are `alder apply`'s, and 3 also when the project is not valid; with
`--json`, standard output is `alder apply`'s document with `environment` and
`host` beside it, and `rebase` for an environment with its own suffix, as for
`project plan`.

**`search`** is the project's saved searches: the `NAME.search.yaml` files
below `alder.yaml`, outside dot-directories, each a base, scope, filter,
attributes and limit ([PROJECT.md](PROJECT.md), "Saved searches"). Without a
name it lists them and connects to nothing; `validate` checks them with the
rest of the project and says how many it found. `search NAME --env ENV` runs
one against that environment and writes its entries as LDIF, exactly what
`GET /export/ldif` writes for the same search, so a result can be committed
and diffed; `--json` writes the entries `POST /search` returns, as one
array. An environment with its own suffix moves the search's base onto it;
the filter is sent as written, and a DN below the project's suffix inside it
is said on standard error (`contains_dn`). A search that stopped at its limit
says so on standard error. Exit 0 the search ran, matched or not; 3 the
project is not valid; 7 usage or a name the project does not have; 8 the
directory refused it or the export did not complete.

**`fmt`** rewrites the project's LDIF files in the form Alder's own exports
take, so that a diff of one shows what changed and not how it was wrapped.
Records, attributes and values keep their order, attribute names their
spelling, and comments stay exactly as written and where they were; what
changes is how each line is written down -- folded at 76 columns, one space
after the colon, base64 only where a value needs it, the DN as Alder writes
DNs, one blank line between records, LF line endings. A plain value with a
trailing space comes out as base64, which is how that space becomes visible.

It validates first and leaves an invalid project untouched, formats every file
before writing any, checks that each new form reads back to exactly the
records the old one held, and replaces a file whole. A symlink inside the
project is written through and stays a symlink. It connects to nothing. The
files it rewrote are listed on standard output, and one line on standard error
counts them (`alder: 3 LDIF files are already in canonical form`).

`--check` writes nothing: it lists the files that are not canonical and exits
1 if there are any, for a CI job or a pre-commit hook. `--json` writes
`{"files": N, "changed": [FILE, …], "written": BOOL}` instead of the list. Exit 0 formatted (or
already canonical), 1 with `--check` some file is not, 3 the project is not
valid, 7 usage, 8 a file could not be read or written.

---

## `alder package`

```sh
alder package create --changes restore.json --title "team schema" --output package.json
alder package inspect package.json
alder package validate package.json
alder plan  --package package.json
alder apply --package package.json --yes
```

A change package is a portable description of intended changes: what to change,
not the operations one environment produced. The same file is carried to each
directory and validated there. See
[CHANGE-PACKAGES.md](CHANGE-PACKAGES.md).

- **`create`** turns a JSON array of change requests into a package. A schema
  change is recorded as the intent it expresses, so it can be carried to a
  server that keeps its schema somewhere else. A `baseline` or an `expect` on a
  change is dropped -- both describe the environment it was planned in -- and a
  password change is refused and recorded as an omission, because a package
  never carries a secret. Dependencies are derived from the changes and written
  into the file.
- **`inspect`** reads a package and checks everything that needs no directory:
  format, version, unknown fields, duplicate identifiers, missing dependencies,
  cycles, DNs, definitions, secrets and the checksum. It needs only `--api-url`,
  so it runs in a pipeline before there are credentials. Exit 0 readable,
  7 not a package (not JSON, or malformed), 8 unreadable, a checksum that
  does not match, or no answer from Alder.
- **`validate`** asks a directory what the package means there: what is ready,
  what it already satisfies, what conflicts, what is missing, what this server
  cannot do.
- **There is no `package apply`.** `alder plan --package` and
  `alder apply --package` validate the package, plan the changes that are ready,
  show the plan, and -- for apply -- send back exactly that plan.
  `--schema-target` says which schema entry an added definition goes to on a
  server that keeps schema in several.

Exit status for `validate`: 0 applicable here or nothing left to do, 2 something
could not be decided, 3 some change cannot be applied here, 7 usage, 8 failure.
`plan --package` and `apply --package` keep their own codes.

Files follow the same rules as everywhere else: `-` is standard input, output is
written atomically, and an existing file is never replaced without `--force`.

---

## `alder key`, `alder sign`, `alder verify`

```sh
alder key generate --output ~/.alder/signing.pem
alder sign config.json --key ~/.alder/signing.pem --signer "alice" --output config.signed.json
alder verify config.signed.json --trusted-keys ~/keys/alice.pub.pem
```

Since 1.15. These three need no Alder server and no directory: they read files,
and the private key is read, used and forgotten. None of them takes the
connection flags.

- **`alder key generate`** writes an Ed25519 private key to `--output` and the
  public key beside it. `--public-output` says where instead. The private key is
  written readable by you only, and never to standard output. Both paths are
  checked before either is written, so an existing file stops the command with
  nothing written, and the two may not be the same file.
- **`alder key show FILE`** prints a public key's key id. A private key is
  refused.
- **`alder sign DOCUMENT --key K --output F`** wraps a snapshot, change package,
  recovery bundle or saved plan in a signed envelope. Signing an already-signed document
  adds a signature beside the first, so two people can sign one document; the
  same key twice is refused. `--signer` records a label, which the signature
  covers along with the time (since 1.44). `--json` reports
  on standard output, so it cannot be combined with `--output -`.
- **`alder verify DOCUMENT --trusted-keys K`** exits 0 verified, 3 untrusted or
  unsigned, 8 invalid. `--trusted-keys` takes a file, a file of several keys, or
  a directory of `.pem` files, and repeats. `--json` prints the result and what
  the document claims to be, never its contents. A trusted signature made
  before 1.44 is marked `(label and time not signed: an older signature)`;
  `--require-signed-labels` refuses it (exit 3). `--min-signers N` asks
  for valid signatures by N distinct keys `--trusted-keys` names, as `apply
  --plan` does, and exits 3 (`signatures_too_few`) with fewer; asking for
  more keys than are named, or giving it without `--trusted-keys`, is a
  usage error (7). See [SIGNING.md](SIGNING.md).

A server started with `alder serve --trusted-keys` reports what a document's
signature amounted to wherever it reads one, and `--require-signature` makes it
read signed documents only. `alder apply --plan` and `alder project apply
--plan` read a signed saved plan, and take `--trusted-keys` to require one. See
[SIGNING.md](SIGNING.md).

---

## `alder replication`

```sh
alder replication --output supplier.json      # connection flags for the supplier
alder replication --output replica.json       # ...and for the replica
alder replication compare supplier.json replica.json
```

`alder replication --output FILE` reads what one server records about its own
replication, the same report as the web interface's Replication card, and
writes it as an `alder-replication` version 1 document with the server's
address and when it was read. Alder does not contact the peers named in it.
As for `snapshot`, `-o` may be left out when standard output is a pipe or a
file.

On OpenLDAP the replication settings are under `cn=config`, which a
database's rootdn cannot read: give `--config-bind-dn` with
`ALDER_CONFIG_BIND_PASSWORD` (or `--config-bind-password-file`) for an
identity that can, such as `cn=admin,cn=config`. Without it the command says
so rather than failing with a bare "No such entry".

`alder replication compare A B` compares two such documents and contacts
nothing at all, the way `alder diff` compares two snapshots. Read each server
from wherever it is reachable, with its own credentials, and compare the files
anywhere. For each suffix and each origin it says:

- **in step**: both hold the same latest change from that origin, with the
  age of that change, because a link that stopped working looks the same as
  one with nothing to send;
- **A is behind** or **B is behind**: that side lacks the origin's changes
  made in a span before the other's latest, *measured by that origin's own
  clock*, so the two servers' clocks need not agree. It is never a count of
  changes: a change sequence says when, not how many;
- **each holds changes the other lacks**, from different origins: ordinary
  for a moment on a pair that both accept writes;
- **not comparable**: the two follow different replication models, belong to
  different 389 DS replica generations, or one replicates a suffix the other
  does not;
- **incomplete**: something one server's report could not read.

When the two files were read more than a minute apart, it says so: a change
made in between is on one and not the other.

`--tolerate DURATION` counts an origin behind by no more than that as in step,
for a monitoring job that should not page on a change in flight; the default
is exact. `--json` prints the comparison. Exit status: 0 in step, 1 behind or
each holding changes the other lacks, 2 incomplete or not comparable.

## `alder indexes advise`

```sh
alder snapshot --kind config --output config.json     # once, with the connection flags
alder indexes advise --log /var/log/dirsrv/slapd-example/access --config config.json
```

Reads a directory server's log -- 389 Directory Server's access log, or
OpenLDAP's written with `loglevel stats` -- against the indexes a
configuration snapshot of the same server holds, and lists the indexes its
searches lacked, ranked by the time those searches took. Nothing is
contacted: the log is read as a stream on the machine it is on, so it can be
any size, and `--log -` reads it from standard input.

- **A search counts** when the server marked it unindexed (389 DS's
  `notes=U` or `notes=A`) or took at least `--slower-than` (default
  `100ms`). OpenLDAP's `not indexed` lines name no operation, so they are
  counted beside a suggestion and never make one.
- **What it suggests** is an attribute and a kind of match (`eq`, `sub`,
  `pres`, `approx`) per backend. An attribute already indexed for other kinds
  only is listed as such: Alder does not change the types of an index that
  exists, so that one is yours to make. An index Alder would refuse to create
  is listed with the reason. It never suggests removing an index.
- **Nothing from the log is printed but attribute names.** Up to three
  example filters per suggestion have every value replaced by `…`; bind DNs
  and client addresses are not read.
- **It adds nothing.** Stage a suggestion like any other change, or from the
  indexes panel in the web interface, which also takes a log of up to 15 MiB.
  Adding an index is not building it at once: OpenLDAP indexes the existing
  entries in the background when the index is added through `cn=config`, and
  389 DS needs a `reindex` task afterwards.

`--json` prints the report. Exit status: 0 nothing suggested, 1 at least one
suggestion, 2 some counted searches were under no backend in the snapshot.

## `alder preflight`

Since 1.14 a configuration snapshot is read too. It is evaluated only against a
directory of the same server software; against another, the report has one
finding, `config_provider_mismatch`, and exits 2.

```sh
alder preflight package.json
alder preflight schema-snapshot.json --all
alder preflight data-snapshot.json --json > preflight.json
cat package.json | alder preflight -
```

Reads a change package, a schema snapshot or a data snapshot against the
directory and reports what would carry across: what is already there, what
could be added, what needs something done first, what contradicts the
directory, what it cannot represent, and what could not be seen. The server
recognises the artifact from its own `format` and `kind`; the client only
refuses what is not JSON before sending it. See [PREFLIGHT.md](PREFLIGHT.md).

A preflight writes nothing, changes nothing in the file, rewrites no DN and maps
no attribute or object class. The human report counts every finding by section
and lists only those that need attention -- prerequisites, incompatible,
unsupported, unknown -- with one line counting the portable, already present
and not-migrated ones it left out (`--all` lists them all), the capabilities the artifact needs, and
what was not evaluated -- access control and server configuration, always.
`--json` writes the report exactly as Alder answered. `--schema-target` names
the schema entry a package's definitions would go to, where the server keeps
several.

Exit status: 0 compatible, 1 compatible once the listed prerequisites are done,
2 incomplete (something could not be decided), 3 incompatible, 7 usage,
including an artifact that is not JSON or that Alder refused as
malformed, 8 failure -- including one whose checksum or signature does not
match.

---

## `alder plan`

```sh
alder plan changes.ldif
alder plan --mode desired people.ldif
cat changes.ldif | alder plan -
alder plan --changes restore.json --json
alder plan --recovery recovery.json
```

`plan` shows what the input would do, without doing it. The plan is Alder's:

- what each change would do;
- what cannot be applied, and the stable problem code saying why;
- the target area (data, schema, configuration);
- membership and reference impact;
- the exact LDIF.

The input is one of:

- **An LDIF document, read according to `--mode`.**
  - `changes` (the default, as in the API): every record is the exact operation
    it states, and a record without a `changetype` is an add.
  - `desired`: the document is the state entries should be in. Entries it does
    not mention are never deleted. `objectClass` is compared with the
    superclasses the schema gives each class, so a record that lists only
    `inetOrgPerson` matches an entry that holds `top`, `person`,
    `organizationalPerson` and `inetOrgPerson`, as 389 DS stores it; a class
    that is really missing or extra is still a change.
- **`--changes`: a JSON array of change requests,** the objects
  `POST /api/v1/plan` takes, for example from `diff --changes-out`. Unknown
  fields are refused, not dropped.
- **`--recovery`: a recovery bundle** written by `alder apply --recovery-out`.
  The file is sent to Alder exactly as it was read, and Alder validates it and
  returns its compensating changes, which are planned like `--changes`. The plan
  is preceded by what the bundle says:
  - when it was made, and how recoverable it is;
  - the directory it was made against, with a warning if this one announces
    itself differently;
  - each applied change, with its limitations;
  - how many compensations no longer match the directory.

LDIF with Windows line endings is read as it is. **A plan never shows a
password or any other sensitive value**: the server withholds it, as
`withheld (26 bytes)` in the LDIF and as a `size` in the JSON.

Exit status is 0 when planned, and 3 when some change cannot be applied as
written.

**`--detailed-exitcode`** makes the exit status answer "is there anything to
do?": 0 when the plan has nothing to change, 2 when it has changes pending, and
3 when some change cannot be applied as written, which wins over 2. The numbers
are `terraform plan -detailed-exitcode`'s. A plan
whose changes are all `unchanged` is 0. It is a flag, never the default, because
0 meaning "planned" is part of the 1.x promise, and it is never read from the
environment. With `--json` the plan is still the one document on standard
output; 2 is only the status.

**`--output FILE` saves the plan** of an LDIF document or of `--changes`, for
`alder apply --plan` to apply exactly it later, through any Alder:

```sh
alder plan changes.ldif --output change.plan.json
alder apply --plan change.plan.json --yes
```

It is the saved plan `alder project plan --output` writes
([proposals/saved-plans.md](proposals/saved-plans.md#the-file)), with the
input it came from (`ldif` or `changes`, the mode, a SHA-256 of what was
read) in place of a project, and the host, bind and any `--config-bind-dn`
in place of an environment. Each change is the plan's own record. A modification expects the
values of the attributes it replaces, under the names the entry returns them
by (`cn` for `commonName` or `2.5.4.3`); **a deletion expects the entry exactly
as it was read**, so it is applied only while the entry still holds what the
reviewer saw deleted. **A rename or a move expects the entry's identity**
(`entryUUID` when the server serves one, as OpenLDAP and 389 DS 2.x do,
else `nsUniqueId`), the values of its current
RDN, and how many entries are below it (`subordinates`), which it moves with
it: another entry later given the same name, or an entry added below a branch,
makes the apply stale, while an edit to any other attribute does not. One whose
identity the bind cannot read, or with more than 10,000 entries below it, is
not saved. References a move leaves dangling are shown in the plan, as for a
deletion, and never rewritten. **A password change is saved without its
password** (since 1.43): give it in `--changes` as
`{"dn": "...", "type": "setpassword"}`, with no `newPassword`. It expects the
entry's identity, as a rename does, and nothing else, so an entry deleted and
re-created with the same DN makes the apply stale. One that carries
`newPassword` is not saved: the point is that the password never passes
through the review. A plan with a value the server withheld is not saved,
nor a `--changes` change that carries its own `expect`: apply those with
`alder apply`. Before
the file is written, its changes are planned once more, exactly as an apply
will plan them, and it is written only if every one applies and that plan is
the one shown, the same action with the same effect on group membership and
the same references found (exit 4 when the directory moved meanwhile). A plan with a change that cannot be applied is
shown and not saved. `--force` replaces an existing file. A `--recovery`
bundle or a `--package` is not saved again: each is already a file of exact
changes, applied as it is.

---

## `alder apply`

```sh
alder apply changes.ldif                          # at a terminal: shows the plan, then asks
alder apply changes.ldif --yes                    # automation
alder apply --changes restore.json --yes --allow-deletes --json
```

`apply` is `plan` followed by applying **exactly the plan that was shown**. It
never sends a change that was not planned.

1. It plans the input, as `alder plan` does.
2. It shows the plan: on standard output, or on standard error with `--json`.
3. It refuses if any change cannot be applied as written (exit 3). If nothing
   would change, it says so and exits 0 without writing.
4. It asks for confirmation, or checks that `--yes` was given.
5. It sends each planned change with the token the plan issued. An exact change
   is sent from the client's own copy, because the plan withholds sensitive
   values. For LDIF, that copy is the document as the server itself parses it.
   A desired-state change is sent from the plan's record. This is the web
   interface's rule, applied the same way.

### Confirmation

- **At a terminal**, the plan is followed by `Apply 3 changes to host:636? [y/N]`
  on standard error. Only `y` or `yes` applies; anything else, including Enter
  and end of input, does not. If the plan deletes entries, the question says how
  many. Ctrl+C at the question ends the command at once with
  `not applied: interrupted before the apply was sent, so nothing was written`
  (exit 5); nothing typed after it is taken as an answer.
- **Anywhere else**, whether a pipe, a CI job or input on standard input,
  nothing is applied unless `--yes` is given. The command plans, and exits 5
  without applying if the plan has anything to apply. A plan with nothing to
  apply exits 0, so an idempotent job needs no `--yes` to find the directory
  already matches.
- **A server started with `--read-only`** says so when the session opens, and
  `apply` refuses (exit 8, `read_only`) before asking, rather than after a yes.
- **`--yes` answers the question and nothing else.** The plan, its problems,
  the refusal of a stale plan and the server's checks all still apply.
- **A plan that deletes entries needs `--allow-deletes` as well**, when `--yes`
  is what answers. `--yes` alone never deletes.

### A saved plan

**`alder apply --plan FILE`** applies a plan `alder plan --output` saved,
instead of planning an input: its changes, planned as they are written,
shown, confirmed and applied with the baselines of that plan. `--yes`,
`--allow-deletes` and `--recovery-out` work as they do for any apply.

- **Refused before connecting (exit 3)** when the file was made against
  another `host:port`, binding as someone else, or with another
  `--config-bind-dn` (one given where the plan had none counts, and none
  given where it had one), and when it is a project's
  saved plan, which `alder project apply --plan` applies with the project's
  own checks. `alder project apply --plan` refuses a change set's plan the
  same way. So is a file that is not read exactly: an unknown key, a key in
  another case, or one given twice.
- **Refused once connected (exit 3)**, before anything is planned, when a
  modification does not expect every attribute it changes, under any of the
  attribute's names.
- **The file is the whole input.** Unlike a project's plan, nothing binds
  its changes to anything else: the input's digest is recorded for a
  reviewer, and checked by nobody. Whoever can edit the file between review
  and apply chooses what runs, within what the bind is allowed to do. Keep
  it where only the people who approve it can write, or sign it, as below.
- **Refused whole (exit 4)** when any of its changes no longer holds: an
  attribute it replaces has changed, an entry it adds now exists, or an
  entry it deletes no longer holds exactly what it held. Nothing is written;
  plan again and review.

**A saved password change.** The plan holds no password, so the apply takes
one per password change, in the order the plan lists them, from exactly one
of:

- **`--new-password-file PATH`**: one password per line, a final line ending
  allowed. `/dev/fd/N` works, so a job can pass the passwords on a file
  descriptor of its own and keep standard input for `--bind-password-stdin`.
- **`--new-password-stdin`**: the same, from standard input. It needs `--yes`,
  and is refused with `--bind-password-stdin` (exit 7).
- **The terminal**, when neither is given and no `--yes`: each entry is asked
  for by its DN, twice, with echo off.

Never from the environment: a variable is inherited by every child process.
Fewer or more passwords than password changes, or an empty line, is refused
(exit 7) before anything is read from the directory; so is `--yes` with
neither flag. The change is then planned again **with** the password, in the
session that applies, so the token it is applied with binds the password
sent. The password is never in the plan shown, the `--json` document, the
recovery bundle (which says the password was not captured) or a log line.

```sh
# reset.json: [{"dn": "uid=svc,ou=services,dc=example,dc=com", "type": "setpassword"}]
alder plan --changes reset.json --output reset.plan.json
alder sign reset.plan.json --key reviewer.pem --output reset.plan.signed.json

# Later, the new password straight from a secret store, on descriptor 3:
alder apply --plan reset.plan.signed.json --trusted-keys reviewers/ \
  --new-password-file /dev/fd/3 --yes 3< <(vault kv get -field=password secret/svc)
```

**A signed saved plan.** The file may be an envelope `alder sign` wrote around
the plan ([SIGNING.md](SIGNING.md#signing-a-saved-plan)). Its plan is read as
strictly as a bare one, and every check above still runs on it.

- **`--trusted-keys PATH`**, repeatable, takes what `alder verify` takes: a
  public key file, a file of several, or a directory of `.pem` files. With it,
  the plan is applied only if it carries a valid signature by one of those
  keys: an unsigned plan is refused (exit 3, `unsigned`), and one signed only
  by other keys (exit 3, `signature_untrusted`). This is stricter than `alder
  serve --trusted-keys`, which still reads an unsigned document unless
  `--require-signature` is given: naming keys on an apply is asking for the
  plan's origin to be established, and a plan nobody signed does not
  establish it.
- **A signature by a key you named that does not match the plan is
  refused** (exit 8, `signature_invalid`). Only a key you name can show that
  a signature does not match. A malformed signature, or one naming an
  algorithm Alder does not know, is refused with or without
  `--trusted-keys`.
- **Without `--trusted-keys`**, a signed plan is applied with its signature
  reported as not checked (`--json` status `unchecked`): a plan edited after
  it was signed still applies. An unsigned plan applies as it always has.
- All of this is decided **before connecting**, with the other exit-3
  refusals, and before anyone is asked to confirm. The plan shown starts with
  who signed it and each key id; with `--json`, the document carries a
  `signature` object shaped like `alder verify --json`'s (`status`,
  `signers`, `detail`, `payload`). `--trusted-keys` is never read from
  `ALDER_*`.
- **`--min-signers N`** asks for valid signatures by N distinct keys
  `--trusted-keys` names, and refuses fewer (exit 3, `signatures_too_few`):
  a two-person rule with no product in between. A signature by a key you did
  not name does not count, and one key's signature counts once however often
  the file carries it. It needs `--trusted-keys`, and no more keys than they
  name (exit 7 otherwise). Without it, one trusted signature is enough, as in
  1.39. Never read from `ALDER_*`.

```sh
alder apply --plan change.plan.signed.json --trusted-keys /etc/alder/reviewers/ --yes

# Two reviewers each sign the same file, in turn:
alder sign change.plan.json --key alice.pem --signer alice --output change.plan.alice.json
alder sign change.plan.alice.json --key bob.pem --signer bob --output change.plan.signed.json
alder apply --plan change.plan.signed.json --trusted-keys /etc/alder/reviewers/ \
  --min-signers 2 --yes
```

### When the directory moves

The plan's tokens bind each operation to the directory state it was planned
against. If an entry changed between the plan and the apply, the server refuses
the whole set: `409 conflict`, `cause: plan_stale`. **Nothing is written, and
the command exits 4.** The client does not plan again and apply; run the
command again to review the new plan. A change that is not the operation that
was planned is refused the same way (`plan_mismatch`, also exit 4).

### Recovery bundles

```sh
alder apply changes.ldif --yes --recovery-out recovery.json
alder plan --recovery recovery.json
alder apply --recovery recovery.json --yes
```

A recovery bundle describes the compensating changes Alder can derive from each
entry as it was immediately before its change. It is not a rollback or a
backup, and it holds no password. See [RECOVERY.md](RECOVERY.md).

- **`--recovery-out FILE` asks Alder for one.**
  - The file is written only once it has been read back and verified as a
    bundle, and only when something was applied.
  - It is created with mode 0600 on Unix.
  - It never replaces an existing file without `--force`.
  - `-` is refused, because standard output carries the plan and the result.
- **After a run that stops partway** (exit 6), the bundle covers the changes
  before the failure, and standard error says where it went. When nothing was
  applied, no file is written.
- **If the bundle does not verify,** no file is written and the command exits 8
  with `recovery_not_written`. The changes it applied are in the directory.
  After a run that stopped partway it exits 6 instead, as any partial apply
  does, and the message says the bundle was not written: that the directory
  changed is the fact a script must not miss.
- **`--recovery FILE` plans and applies a bundle's changes** like any other
  input: shown, confirmed, and applied with the plan's tokens.
  - A compensation whose entry has changed since the original apply is a
    conflict (exit 3), never an overwrite.
  - A bundle applied a second time finds conflicts.
  - A bundle made against a directory that announces a different vendor or
    naming contexts is refused (exit 5, `origin_mismatch`) unless
    `--allow-origin-mismatch` is given. What a directory announces is not proof
    of which one it is.
- **None of these flags reads the environment.**

### When an apply stops partway

Changes are applied in order, one at a time, because a directory has no
transaction across entries.

- **Exit 6:** a change was refused after earlier ones were written. The output
  says how many were applied.
- **Exit 8:** the first change was refused, so nothing was written.
- **Exit 8 with `outcome_unknown`:** the request was sent and no answer came
  back, for example because the connection dropped, or Ctrl+C was pressed twice
  while it was in flight. Some changes may have been written, so plan again
  before retrying.

---

## Automation

[`examples/project/`](../examples/project/) is a complete Alder project with a
GitHub Actions workflow and a GitLab CI file: `validate` on every pull request,
and `project plan --detailed-exitcode` for each environment on the default
branch and on a schedule. Two optional files beside them apply a saved plan
after a person approves it: `project plan --output` in one job, `project apply
--plan` in a second behind a protected environment.

A drift check in CI (Linux or macOS):

```sh
export ALDER_API_URL=https://alder.internal.example.com
export ALDER_HOST=ldap1.internal.example.com
export ALDER_BIND_DN=cn=drift-reader,ou=service,dc=example,dc=com
# ALDER_BIND_PASSWORD comes from the CI secret store

alder diff baseline.json @live --json > drift.json
case $? in
  0) echo "no drift" ;;
  1) echo "drift found"; exit 1 ;;
  2) echo "incomplete comparison: the reader cannot see everything"; exit 1 ;;
  *) echo "the check itself failed"; exit 1 ;;
esac
```

Applying a reviewed change, and treating a stale plan as its own outcome:

```sh
alder apply --mode changes change.ldif --yes --json > result.json
status=$?
if [ "$status" -eq 4 ]; then
  echo "the directory changed since the plan; review again" >&2
fi
exit "$status"
```

The same on Windows, in PowerShell:

```powershell
$env:ALDER_API_URL = "https://alder.internal.example.com"
$env:ALDER_HOST = "ldap1.internal.example.com"
$env:ALDER_BIND_DN = "cn=drift-reader,ou=service,dc=example,dc=com"
# $env:ALDER_BIND_PASSWORD is set from the secret store

alder.exe snapshot --base "ou=people,dc=example,dc=com" --output "C:\snapshots\people.json" --force
alder.exe diff "C:\snapshots\people.json" "@live" --json | Out-File -Encoding utf8 drift.json
if ($LASTEXITCODE -eq 1) { Write-Output "drift found" }
```

In PowerShell, quote `@live`, because `@` starts a splat. When piping a snapshot
into `alder diff -`, prefer `Get-Content -Raw` or a file argument: older
PowerShell versions re-encode text sent through a pipe.

---

## Interrupting and timeouts

**Ctrl+C cancels the command's request and closes its session.** SIGTERM,
which a CI runner or a container stop sends, does the same. A capture
interrupted partway leaves no file. An interrupted command exits 8
(`interrupted`), except at the apply question and at a password prompt, where
it exits 5 because nothing was sent or written.

**An apply already sent is waited for.** The first Ctrl+C after the apply
request has gone says so and waits for Alder's answer, so that what was
written is reported exactly; a second one stops waiting, and the outcome is
reported as unknown (exit 8, `outcome_unknown`).

The server does not learn that a client disconnected. This is a property of the
HTTP server library, described in [SECURITY.md](../SECURITY.md). A read already
running there, such as a capture or a comparison, finishes within the server's
own per-operation limits and its result is discarded. An apply interrupted after
it was sent may have written some changes, and the command says so.

`--timeout` (default ten minutes) bounds the whole command, connection
included.

---

## Which servers the client works with

The client uses these endpoints. Each row names the oldest server that has
everything the commands in it call.

| Commands | Endpoints | Needs a server of |
|---|---|---|
| all | `/session`, `/source` | any 1.x |
| `plan`, `apply` | `/plan` with LDIF and `mode`, `/import/ldif`, `/changeset/apply` with plan tokens | 1.6 or later, where a plan token binds the secrets in the operation it plans |
| `snapshot`, `diff` | `/snapshots/capture`, `/diff` | 1.7 or later |
| `diff` of two snapshot files, with no directory flags | `/diff` without a session | 1.8 or later |
| `apply --recovery-out`, `plan` and `apply --recovery` | `recovery` on `/changeset/apply`, `/recovery/inspect` | 1.9 or later |
| `snapshot --kind schema`, `diff --schema-target` | schema kind on `/snapshots/capture` and `/diff` | 1.10 or later |
| `package create`, `package inspect`, `package validate`, `plan` and `apply --package` | `/packages/build`, `/packages/inspect`, `/packages/validate` | 1.11 or later |
| `preflight` | `/preflight` | 1.12 or later; a configuration snapshot as its source needs 1.14 |
| `snapshot --kind config`, configuration in `diff` | config kind on `/snapshots/capture` and `/diff` | 1.13 or later |
| `project plan`, `project apply`, the unmanaged-entries report | `/plan`, `/changeset/apply`, `/snapshots/capture`, and `/schema` for an environment with its own suffix | 1.7 or later |
| `get`, `search` | `/export/ldif` with `attributes`, and `/search` | every 1.x; a server before 1.37 ignores `--attributes` |
| `project search NAME` | `/export/ldif` with `attributes`, and `/search` | `/export/ldif` and `/search` are in every 1.x; a server before saved searches ignores `attributes` and exports every user attribute |

`project init`, `project validate`, `project fmt`, `project search` without a name, `key`, `sign` and `verify` call no server.

So a server of 1.14 or later provides everything this client calls. A server
without an endpoint the client needs is reported by name and version
(`unsupported_server`), not as a bare HTTP 404. `alder version --api-url …`
shows both versions. The snapshot format follows the snapshot compatibility
promise: version 1 is read by every 1.x release from 1.7 on.

---

## Limitations

- **A sensitive value in a desired-state record is applied from your
  document, not from the plan.** The plan withholds the value (`withheld (11
  bytes)`); `alder apply --mode desired` puts the value back from the LDIF it
  read before sending the change. A saved plan (`--output`) cannot do that,
  and neither can the web interface's desired-state import: there, write the
  change as a `changetype: modify` record with `replace:` and apply it in the
  default `--mode changes`.
- **A subtree is deleted deepest first.** Each change is planned against the
  directory as the changes before it leave it, so a document that deletes the
  leaves and then their parents plans and applies whole, in one run (`Deletes
  the subtree … (4 entries)`). A parent listed before its children is still
  planned as `conflict` (`has_children`): changes are not reordered, and `apply`
  refuses a plan with a conflict in it (exit 3) rather than applying part of it.
  Put the deepest entries first. A recovery bundle already does: its
  compensations run in reverse, so undoing the add of an entry and one below it
  takes one apply.
- **Every comparison must fit in one 16 MB request.**
- No colour, no configuration file, and no YAML or table output formats.
  Shell completion completes commands, flags, and the values of `--tls`,
  `--kind`, `--mode` and `--scope`, and environment names for `--env` (from
  the project's `alder.yaml`); it does not complete saved-search names.
- **A project is planned in one request,** so it is bounded by what one plan
  carries: the changeset limit on records, and 8 MB of LDIF.
