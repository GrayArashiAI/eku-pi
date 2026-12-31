/**
 * A web address in a text. One that follows a printable ASCII character directly is part of
 * something longer, such as the query of an address written without its scheme.
 */
const WEB_ADDRESS_RE = /(?<![!-~])https?:\/\/\S+/gi;

/** What a link given to a tool may be: the addresses in its text, or all of it without a scheme. */
export function linkCandidates(text: string): string[] {
  return text.match(WEB_ADDRESS_RE) ?? [`https://${text.trim()}`];
}

export function httpsUrl(url: string | null | undefined): string | null {
  return url && URL.canParse(url) && new URL(url).protocol === 'https:' ? url : null;
}
