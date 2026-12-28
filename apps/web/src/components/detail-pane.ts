/** Whether a pane's top is above or below the window, where a pick would change nothing in sight. */
export function outOfView(top: number, viewportHeight: number): boolean {
  return top < 0 || top >= viewportHeight;
}

/**
 * The items before and after the open one. One that left the list while open, as a save can make
 * it fail the filter, is between the neighbours it had at `lastIndex`. -1 stands for no place.
 */
export function neighbours<T>(
  items: readonly T[],
  index: number,
  lastIndex: number,
): { previous: T | null; next: T | null } {
  const at = index >= 0 ? index : lastIndex;
  if (at < 0) return { previous: null, next: null };
  return {
    previous: items[at - 1] ?? null,
    next: items[index >= 0 ? at + 1 : at] ?? null,
  };
}
