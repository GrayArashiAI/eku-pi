/** What a thrown value says, for a log, an alert or a result. */
export function errorText(err: unknown): string {
  // Node gives one of these, without a message, when none of a host's addresses answers.
  if (err instanceof AggregateError && err.message === '') {
    return err.errors.map(errorText).join('; ');
  }
  return err instanceof Error ? err.message : String(err);
}
