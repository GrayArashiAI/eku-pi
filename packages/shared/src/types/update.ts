/** Where the releases are, on GitHub. */
export const REPOSITORY = 'GrayArashiAI/eku-pi';

/** GET /api/update, and what a check answers with. */
export interface UpdateStatusDto {
  /** The running version. */
  current: string;
  /** The latest release when it is newer than the running version. */
  available: string | null;
  /** When GitHub last answered; null before the first answer since the start. */
  checkedAt: number | null;
}
