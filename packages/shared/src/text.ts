/** The end of a slice, moved back one unit when it would split a surrogate pair. */
export function sliceEnd(text: string, end: number): number {
  if (end >= text.length || end <= 0) return end;
  const code = text.charCodeAt(end - 1);
  return code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
}

/** The first maxChars characters at most, never ending in half an emoji. */
export function headOf(text: string, maxChars: number): string {
  return text.slice(0, sliceEnd(text, Math.max(0, maxChars)));
}

/** At most maxChars characters, the last one an ellipsis when something was cut. */
export function cutText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${headOf(text, maxChars - 1)}…`;
}
