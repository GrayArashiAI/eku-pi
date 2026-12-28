/** The list with an item added at its end, or without it. */
export function switched(list: readonly string[], item: string, on: boolean): string[] {
  const others = list.filter((x) => x !== item);
  return on ? [...others, item] : others;
}
