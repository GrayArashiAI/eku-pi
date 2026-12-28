/** What a thrown value says, for a log, an alert or a result. */
export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
