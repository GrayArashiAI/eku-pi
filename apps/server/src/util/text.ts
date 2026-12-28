/** Collapses every run of whitespace to one space and trims the ends. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** 12.3万 from 10 000 on. */
export function formatCount(n: number): string {
  if (n < 10_000) return String(n);
  return `${(n / 10_000).toFixed(1).replace(/\.0$/, '')}万`;
}
