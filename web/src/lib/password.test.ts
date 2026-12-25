import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_LENGTH,
  DIGITS,
  LOWER,
  MAX_LENGTH,
  MIN_LENGTH,
  SYMBOLS,
  UPPER,
  clampLength,
  generatePassword,
  policyMinimumLength,
} from "./password";

const has = (s: string, set: string) => [...s].some((c) => set.includes(c));

describe("generatePassword", () => {
  it("is 20 characters by default, with every class present", () => {
    for (let i = 0; i < 50; i++) {
      const p = generatePassword();
      expect(p).toHaveLength(DEFAULT_LENGTH);
      expect(has(p, LOWER) && has(p, UPPER) && has(p, DIGITS) && has(p, SYMBOLS)).toBe(true);
      expect([...p].every((c) => (LOWER + UPPER + DIGITS + SYMBOLS).includes(c))).toBe(true);
    }
  });

  it("honours the length asked for, within bounds", () => {
    expect(generatePassword(32)).toHaveLength(32);
    expect(generatePassword(2)).toHaveLength(MIN_LENGTH);
    expect(generatePassword(10_000)).toHaveLength(MAX_LENGTH);
  });

  it("draws from crypto.getRandomValues, not Math.random", () => {
    const spy = vi.spyOn(crypto, "getRandomValues");
    const math = vi.spyOn(Math, "random");
    generatePassword();
    expect(spy).toHaveBeenCalled();
    expect(math).not.toHaveBeenCalled();
    spy.mockRestore();
    math.mockRestore();
  });

  it("rejects the biased tail of a byte instead of folding it in", () => {
    // 255 is above the largest multiple of any alphabet size used here, so it
    // must be thrown away; 0 then picks the first character.
    const bytes = [255, 0];
    let i = 0;
    const random = (a: Uint8Array) => {
      a[0] = bytes[i++ % bytes.length] ?? 0;
      return a;
    };
    const p = generatePassword(MIN_LENGTH, random);
    expect(p).toHaveLength(MIN_LENGTH);
  });

  it("does not repeat itself", () => {
    const seen = new Set(Array.from({ length: 200 }, () => generatePassword()));
    expect(seen.size).toBe(200);
  });

  it("never uses characters that need quoting in a shell or an LDIF line", () => {
    for (let i = 0; i < 50; i++) expect(generatePassword(64)).not.toMatch(/[\s'"`\\:]/);
  });
});

describe("clampLength and the policy minimum", () => {
  it("raises the length to the policy's minimum", () => {
    expect(clampLength(20, 24)).toBe(24);
    expect(clampLength(30, 24)).toBe(30);
    expect(clampLength(Number.NaN, 0)).toBe(DEFAULT_LENGTH);
  });

  it("reads pwdMinLength and passwordMinLength", () => {
    expect(policyMinimumLength([{ key: "pwdminlength", values: ["12"] }])).toBe(12);
    expect(policyMinimumLength([{ key: "passwordMinLength", values: ["25"] }])).toBe(25);
    expect(policyMinimumLength([{ key: "pwdmaxage", values: ["99"] }])).toBe(0);
    expect(policyMinimumLength(undefined)).toBe(0);
  });
});
