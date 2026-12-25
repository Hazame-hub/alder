import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DirectoryServer } from "./servers";

/**
 * Reading and arranging the directory without going through Alder.
 *
 * A journey ends by asking the directory what is true, and it must not ask
 * Alder: an application that confirms its own write proves only that it
 * agrees with itself. So this uses the servers' own command-line tools,
 * inside their containers, on the container loopback -- a different client,
 * a different code path, and the one an administrator would reach for to
 * check Alder's work by hand.
 *
 * It also arranges the state a journey starts from and removes it after, for
 * the same reason the conformance suite does: proofs that leave entries
 * behind break the inventory assertions, and the next run.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const composeFile = path.join(repoRoot, "test", "compose", "docker-compose.yml");

export type Attributes = Record<string, string[]>;

function run(server: DirectoryServer, tool: string, args: string[], input?: string) {
  const res = spawnSync(
    "docker",
    [
      "compose", "-f", composeFile, "exec", "-T", server.service,
      tool, "-x",
      "-H", `ldap://localhost:${server.innerLdapPort}`,
      "-D", server.bindDN, "-w", server.bindPassword,
      ...args,
    ],
    { input, encoding: "utf8" },
  );
  if (res.error) {
    throw new Error(`could not run ${tool} in ${server.service}: ${res.error.message} -- is the harness up? (task compose:up)`);
  }
  return { code: res.status ?? -1, out: res.stdout ?? "", err: res.stderr ?? "" };
}

/**
 * The entry as the server holds it, or null when it does not exist.
 *
 * Attribute names come back lower-cased, so a journey compares without
 * caring how a server chose to spell them.
 */
export function read(server: DirectoryServer, dn: string, attributes: string[] = []): Attributes | null {
  const { code, out, err } = run(server, "ldapsearch", ["-LLL", "-o", "ldif-wrap=no", "-b", dn, "-s", "base", ...attributes]);
  if (code === 32) return null; // noSuchObject: an answer, not a failure
  if (code !== 0) throw new Error(`ldapsearch ${dn} on ${server.name} exited ${code}: ${err.trim()}`);
  return parseEntry(out);
}

/** Adds an entry from LDIF, failing loudly if the server refuses it. */
export function add(server: DirectoryServer, ldif: string): void {
  const { code, err } = run(server, "ldapmodify", ["-a"], ldif);
  if (code !== 0) throw new Error(`adding on ${server.name} exited ${code}: ${err.trim()}`);
}

/**
 * Changes an entry behind Alder's back, from LDIF change records: the
 * out-of-band edit a drift journey has to find.
 */
export function modify(server: DirectoryServer, ldif: string): void {
  const { code, err } = run(server, "ldapmodify", [], ldif);
  if (code !== 0) throw new Error(`modifying on ${server.name} exited ${code}: ${err.trim()}`);
}

/** Removes an entry; one that is already gone is not an error. */
export function remove(server: DirectoryServer, dn: string): void {
  const { code, err } = run(server, "ldapdelete", [dn]);
  if (code !== 0 && code !== 32) throw new Error(`deleting ${dn} on ${server.name} exited ${code}: ${err.trim()}`);
}

/**
 * Parses one LDIF entry. The output is requested unwrapped, so there is no
 * line folding to undo; a value the server chose to base64-encode is
 * decoded, so a journey compares the text a person typed.
 */
export function parseEntry(ldif: string): Attributes {
  const out: Attributes = {};
  for (const line of ldif.split(/\r?\n/)) {
    if (!line || line.startsWith("#") || line.startsWith("dn:")) continue;
    const b64 = line.indexOf(":: ");
    const plain = line.indexOf(": ");
    let name: string;
    let value: string;
    if (b64 > 0 && (plain < 0 || b64 < plain)) {
      name = line.slice(0, b64);
      value = Buffer.from(line.slice(b64 + 3), "base64").toString("utf8");
    } else if (plain > 0) {
      name = line.slice(0, plain);
      value = line.slice(plain + 2);
    } else {
      continue;
    }
    (out[name.toLowerCase()] ??= []).push(value);
  }
  return out;
}

/**
 * The DNs a search returns, as the server's own ldapsearch finds them, in
 * the order it returned them. A DN the server base64-encoded is decoded.
 */
export function search(
  server: DirectoryServer,
  base: string,
  scope: "base" | "one" | "sub",
  filter: string,
): string[] {
  const { code, out, err } = run(server, "ldapsearch", ["-LLL", "-o", "ldif-wrap=no", "-b", base, "-s", scope, filter, "1.1"]);
  if (code !== 0) throw new Error(`ldapsearch ${filter} under ${base} on ${server.name} exited ${code}: ${err.trim()}`);
  const dns: string[] = [];
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith("dn:: ")) dns.push(Buffer.from(line.slice(5), "base64").toString("utf8"));
    else if (line.startsWith("dn: ")) dns.push(line.slice(4));
  }
  return dns;
}

/**
 * Removes an entry and everything under it, deepest first; one that is
 * already gone is not an error. For the containers a journey fills with
 * hundreds of children, which `remove` would refuse one at a time.
 */
export function removeSubtree(server: DirectoryServer, dn: string): void {
  const { code, err } = run(server, "ldapdelete", ["-r", dn]);
  if (code !== 0 && code !== 32) throw new Error(`deleting the subtree ${dn} on ${server.name} exited ${code}: ${err.trim()}`);
}

/**
 * Whether the server accepts a simple bind as `dn` with `password`, asked
 * with its own ldapwhoami rather than through Alder: a lock or a new password
 * is only real if the directory itself honours it.
 */
export function canBind(server: DirectoryServer, dn: string, password: string): boolean {
  const res = spawnSync(
    "docker",
    [
      "compose", "-f", composeFile, "exec", "-T", server.service,
      "ldapwhoami", "-x",
      "-H", `ldap://localhost:${server.innerLdapPort}`,
      "-D", dn, "-w", password,
    ],
    { encoding: "utf8" },
  );
  if (res.error) throw new Error(`could not run ldapwhoami in ${server.service}: ${res.error.message}`);
  if (res.status === 0) return true;
  // 49 is invalidCredentials, which is also how both servers answer a bind
  // as a locked account; 53 is unwillingToPerform, which 389 DS may use.
  if (res.status === 49 || res.status === 53) return false;
  throw new Error(`ldapwhoami as ${dn} on ${server.name} exited ${res.status}: ${(res.stderr ?? "").trim()}`);
}

/** An inetOrgPerson as LDIF, the shape every disposable account here takes. */
export function personLdif(dn: string, uid: string, cn: string, extra: string[] = []): string {
  return [
    `dn: ${dn}`,
    "objectClass: top",
    "objectClass: person",
    "objectClass: organizationalPerson",
    "objectClass: inetOrgPerson",
    `uid: ${uid}`,
    `cn: ${cn}`,
    "sn: Journey",
    ...extra,
    "",
  ].join("\n");
}
