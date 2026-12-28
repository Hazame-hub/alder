import { afterEach, describe, expect, it, vi } from "vitest";
import { initialTheme, setTheme, storedTheme } from "./theme";

// The theme survives a reload, the system preference is only the default,
// and a storage that is denied or tampered with costs the memory, not the
// page.

const stub = (items: Record<string, string>, opts: { denied?: boolean; dark?: boolean } = {}) => {
  const toggled: [string, boolean][] = [];
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (k: string) => {
        if (opts.denied) throw new Error("SecurityError");
        return items[k] ?? null;
      },
      setItem: (k: string, v: string) => {
        if (opts.denied) throw new Error("QuotaExceededError");
        items[k] = v;
      },
    },
    matchMedia: () => ({ matches: opts.dark === true }),
  });
  vi.stubGlobal("document", {
    documentElement: { classList: { toggle: (c: string, on: boolean) => toggled.push([c, on]) } },
  });
  return toggled;
};

afterEach(() => vi.unstubAllGlobals());

describe("the remembered theme", () => {
  it("falls back to the system preference when nothing was chosen", () => {
    stub({}, { dark: true });
    expect(storedTheme()).toBeNull();
    expect(initialTheme()).toBe("dark");
    stub({}, { dark: false });
    expect(initialTheme()).toBe("light");
  });

  it("prefers the stored choice over the system", () => {
    stub({ "alder.theme.v1": "light" }, { dark: true });
    expect(initialTheme()).toBe("light");
  });

  it("ignores a stored value it does not recognise", () => {
    stub({ "alder.theme.v1": "<script>" }, { dark: false });
    expect(storedTheme()).toBeNull();
    expect(initialTheme()).toBe("light");
  });

  it("writes the choice and puts it on the document", () => {
    const items: Record<string, string> = {};
    const toggled = stub(items);
    setTheme("dark");
    expect(items["alder.theme.v1"]).toBe("dark");
    expect(toggled).toContainEqual(["dark", true]);
  });

  it("survives a storage that refuses", () => {
    const toggled = stub({}, { denied: true, dark: true });
    expect(initialTheme()).toBe("dark");
    expect(() => setTheme("light")).not.toThrow();
    expect(toggled).toContainEqual(["dark", false]);
  });
});
