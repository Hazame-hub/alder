import type { ObjectViewColumn, SearchResultEntry } from "@/lib/api";

/**
 * The suggested columns worth showing for the rows loaded.
 *
 * The server suggests columns from the schema: what the matched classes
 * permit, in the order directories usually fill them. It cannot know what a
 * given directory fills. GID number is permitted on every group and was empty
 * on 17 of 20 rows of the test directory, because most of its groups are not
 * POSIX groups: a column of blanks that pushes the useful ones off a phone.
 *
 * So a suggested column empty on more than half the loaded rows is left out,
 * and stays in the column picker for anyone who wants it. The first column is
 * always kept, since it is what a row is recognised by. Columns the user chose
 * are not passed through here: a choice is not second-guessed.
 */
export function filledColumns(
  columns: ObjectViewColumn[],
  entries: SearchResultEntry[] | undefined,
): ObjectViewColumn[] {
  if (!entries || entries.length === 0) return columns;
  return columns.filter((column, i) => {
    if (i === 0) return true;
    const folded = column.attribute.toLowerCase();
    const filled = entries.filter((e) =>
      e.attributes?.some((a) => a.name.toLowerCase() === folded && (a.values?.length ?? 0) > 0),
    ).length;
    return filled * 2 >= entries.length;
  });
}
