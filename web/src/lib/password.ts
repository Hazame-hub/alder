/**
 * A strong random password, for the Set password dialog.
 *
 * Drawn from crypto.getRandomValues and nothing else -- Math.random is not a
 * source of secrets. Rejection sampling keeps every character equally likely:
 * a byte taken modulo an alphabet whose size does not divide 256 favours the
 * first few characters, which is a small bias and an avoidable one.
 *
 * At least one character from each class, because a server checking quality
 * (passwordMinDigits, passwordMinSpecials, pwdCheckQuality) refuses a password
 * that happens to have none, and a generated password that the server refuses
 * is a generator that did not work. The symbols are ones that survive a shell
 * and an LDIF line unquoted: no quotes, no backslash, no space, no colon.
 *
 * The result is returned and nothing else happens to it: it is not logged,
 * stored, or put anywhere the caller did not put it.
 */

export const LOWER = "abcdefghijkmnopqrstuvwxyz";
export const UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
export const DIGITS = "23456789";
export const SYMBOLS = "!#$%&*+-=?@^_~";

export const DEFAULT_LENGTH = 20;
export const MIN_LENGTH = 8;
export const MAX_LENGTH = 128;

type Random = (array: Uint8Array) => Uint8Array;

const browserRandom: Random = (array) => crypto.getRandomValues(array);

/** One uniformly chosen index below n (n <= 256). */
function pick(n: number, random: Random): number {
  const limit = 256 - (256 % n);
  const buf = new Uint8Array(1);
  for (;;) {
    random(buf);
    const byte = buf[0] ?? 255;
    if (byte < limit) return byte % n;
  }
}

/** The length to generate: the one asked for, kept within bounds and at least the policy's minimum. */
export function clampLength(length: number, policyMinimum = 0): number {
  const floor = Math.max(MIN_LENGTH, Math.min(policyMinimum, MAX_LENGTH));
  if (!Number.isFinite(length)) return Math.max(DEFAULT_LENGTH, floor);
  return Math.min(MAX_LENGTH, Math.max(floor, Math.round(length)));
}

export function generatePassword(length = DEFAULT_LENGTH, random: Random = browserRandom): string {
  const n = clampLength(length);
  const classes = [LOWER, UPPER, DIGITS, SYMBOLS];
  const all = classes.join("");
  const chars: string[] = classes.map((c) => c.charAt(pick(c.length, random)));
  while (chars.length < n) chars.push(all.charAt(pick(all.length, random)));
  // Fisher-Yates, so the guaranteed characters are not always first.
  for (let i = chars.length - 1; i > 0; i--) {
    const j = pick(i + 1, random);
    const swap = chars[i] ?? "";
    chars[i] = chars[j] ?? "";
    chars[j] = swap;
  }
  return chars.join("");
}

/**
 * The minimum length the policy in force asks for, where the report carries
 * one: pwdMinLength on the ppolicy overlay, passwordMinLength on 389 DS.
 */
export function policyMinimumLength(settings: { key: string; values: string[] }[] | undefined): number {
  let min = 0;
  for (const s of settings ?? []) {
    const key = s.key.toLowerCase();
    if (key !== "pwdminlength" && key !== "passwordminlength") continue;
    const n = Number.parseInt(s.values[0] ?? "", 10);
    if (Number.isFinite(n) && n > min) min = n;
  }
  return min;
}
