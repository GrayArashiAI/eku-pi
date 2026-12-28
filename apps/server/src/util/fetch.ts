/** The subset of fetch that HTTP clients take, so tests can inject a fake. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
