/** What is ticked, by path, so that a list that is read anew leaves it alone. */
export interface Selection {
  paths: ReadonlySet<string>;
  /** Where a range starts: at the one that was ticked last. */
  anchor: string | null;
}

export const NOTHING: Selection = { paths: new Set(), anchor: null };

export function toggled({ paths }: Selection, path: string): Selection {
  const next = new Set(paths);
  if (!next.delete(path)) next.add(path);
  return { paths: next, anchor: path };
}

/** Adds everything from the anchor to `path`, in the order it is shown. */
export function extendedTo(
  { paths, anchor }: Selection,
  path: string,
  order: readonly string[],
): Selection {
  const from = anchor === null ? -1 : order.indexOf(anchor);
  const to = order.indexOf(path);
  if (from < 0) return { paths: new Set([...paths, path]), anchor: path };
  const range = order.slice(Math.min(from, to), Math.max(from, to) + 1);
  return { paths: new Set([...paths, ...range]), anchor };
}
