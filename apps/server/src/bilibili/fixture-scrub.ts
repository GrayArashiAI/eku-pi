/**
 * Recorded yt-dlp runs keep only what the tests read. Format lists, request headers and cookie
 * fields carry the login cookie and signed media URLs, and a URL's query string can carry
 * tracking or signing parameters, so all of them go before a run becomes a fixture.
 */

const DROPPED_KEYS = new Set([
  'formats',
  'requested_formats',
  'requested_downloads',
  'http_headers',
]);
const COOKIE_KEY = /cookie/i;
const URL_WITH_QUERY = /(https?:\/\/[^\s"'<>?#]*)\?[^\s"'<>#]*/g;

function droppedKey(key: string): boolean {
  return DROPPED_KEYS.has(key) || COOKIE_KEY.test(key);
}

/** The value with those keys removed and every URL's query string cut, at any depth. */
export function scrubYtDlpValue(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(URL_WITH_QUERY, '$1');
  if (Array.isArray(value)) return value.map(scrubYtDlpValue);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !droppedKey(key))
        .map(([key, inner]) => [key, scrubYtDlpValue(inner)]),
    );
  }
  return value;
}

/** What a fixture still carries that scrubbing removes, by JSON path; empty when it is clean. */
export function fixtureProblems(value: unknown, at = '$'): string[] {
  if (typeof value === 'string') {
    const problems: string[] = [];
    if (value.replace(URL_WITH_QUERY, '$1') !== value) problems.push(`${at}: URL with a query`);
    if (value.includes('SESSDATA')) problems.push(`${at}: SESSDATA`);
    return problems;
  }
  if (Array.isArray(value)) {
    return value.flatMap((inner, i) => fixtureProblems(inner, `${at}[${i}]`));
  }
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, inner]) => [
      ...(droppedKey(key) ? [`${at}.${key}: dropped key`] : []),
      ...(key.includes('SESSDATA') ? [`${at}.${key}: SESSDATA`] : []),
      ...fixtureProblems(inner, `${at}.${key}`),
    ]);
  }
  return [];
}

/** Scrubs a recorded run; throws when SESSDATA is still in it, since the run is then unusable. */
export function scrubRecordedRun(run: unknown): unknown {
  const scrubbed = scrubYtDlpValue(run);
  if (JSON.stringify(scrubbed).includes('SESSDATA')) {
    throw new Error('The recorded run still contains SESSDATA after scrubbing');
  }
  return scrubbed;
}
