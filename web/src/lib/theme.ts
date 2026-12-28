import { useSyncExternalStore } from "react";

/**
 * Light or dark, remembered.
 *
 * The toggle used to live in the header's own state, so every reload went
 * back to whatever the operating system preferred and somebody who had
 * chosen dark chose it again each morning. The choice is kept in this
 * browser's localStorage now, beside the remembered connection, and the
 * system preference is only the default for somebody who never chose.
 *
 * A module store rather than a context: the header's button and the jump
 * palette's "Toggle theme" both change it, and they sit in different
 * subtrees.
 */

export type Theme = "light" | "dark";

const KEY = "alder.theme.v1";

/** What was chosen, or null for "never chose". Every access is guarded, as in recent-connection. */
export function storedTheme(): Theme | null {
  try {
    const raw = window.localStorage.getItem(KEY);
    return raw === "light" || raw === "dark" ? raw : null;
  } catch {
    return null;
  }
}

function systemTheme(): Theme {
  try {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  } catch {
    return "light";
  }
}

/** The theme to show: the stored choice, else the system's. */
export function initialTheme(): Theme {
  return storedTheme() ?? systemTheme();
}

let current: Theme | null = null;
const listeners = new Set<() => void>();

function read(): Theme {
  current ??= initialTheme();
  return current;
}

/** Puts the theme on the document. Called once before the first render, so a reload does not flash. */
export function applyTheme(theme: Theme = read()): void {
  document.documentElement.classList.toggle("dark", theme === "dark");
}

export function setTheme(theme: Theme): void {
  current = theme;
  try {
    window.localStorage.setItem(KEY, theme);
  } catch {
    // Quota, private mode, or storage denied. The toggle still works for this tab.
  }
  applyTheme(theme);
  listeners.forEach((l) => l());
}

export function toggleTheme(): void {
  setTheme(read() === "dark" ? "light" : "dark");
}

export function useTheme(): Theme {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    read,
    () => "light",
  );
}
