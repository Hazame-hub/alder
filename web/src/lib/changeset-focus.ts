/**
 * Where keyboard focus goes after a row of the changeset list moves or leaves.
 *
 * The button that was pressed either disappears (Remove) or can turn disabled
 * (Move later on the row that reached the bottom), and a disabled or removed
 * element drops focus to <body>: a keyboard user is thrown back to the top of
 * the page and a screen reader says nothing. These pick the control that takes
 * over, and the sentence a polite live region reads out.
 */

export type RowControl = "earlier" | "later" | "remove";

export type FocusTarget =
  | { kind: "row"; id: string; control: RowControl }
  | { kind: "heading" };

/**
 * After moving the row from `from` by `delta` in a list of `length`, the
 * arrow to focus on that row: the one pressed if it is still enabled, else
 * the other one.
 */
export function focusAfterMove(
  id: string,
  from: number,
  delta: number,
  length: number,
): { target: FocusTarget; announce: string } | null {
  const to = from + delta;
  if (from < 0 || to < 0 || to >= length) return null;
  const pressed: RowControl = delta < 0 ? "earlier" : "later";
  const stillEnabled = pressed === "earlier" ? to > 0 : to < length - 1;
  const control: RowControl = stillEnabled ? pressed : pressed === "earlier" ? "later" : "earlier";
  return {
    // A list of one has no arrow enabled; the row's Remove is the safe place.
    target: { kind: "row", id, control: length < 2 ? "remove" : control },
    announce: `Moved to position ${to + 1} of ${length}`,
  };
}

/**
 * After removing the row at `index` from `ids` (the list before the removal),
 * the next row's Remove, else the previous row's, else the heading.
 */
export function focusAfterRemove(
  ids: readonly string[],
  index: number,
): { target: FocusTarget; announce: string } {
  const left = ids.length - 1;
  const next = ids[index + 1];
  const previous = index > 0 ? ids[index - 1] : undefined;
  const target: FocusTarget =
    next !== undefined
      ? { kind: "row", id: next, control: "remove" }
      : previous !== undefined
        ? { kind: "row", id: previous, control: "remove" }
        : { kind: "heading" };
  const announce =
    left <= 0
      ? "Removed; the changeset is empty"
      : `Removed; ${left} change${left === 1 ? "" : "s"} left`;
  return { target, announce };
}
