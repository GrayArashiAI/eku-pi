/** Where the releases are, on GitHub. */
export const REPOSITORY = 'GrayArashiAI/eku-pi';

/** GET /api/update, and what a check and an installation answer with. */
export interface UpdateStatusDto {
  /** The running version. */
  current: string;
  /** The latest release when it is newer than the running version. */
  available: string | null;
  /** When GitHub last answered; null before the first answer since the start. */
  checkedAt: number | null;
  /** Whether the updater container is set up and `available` is a release it can install. */
  canInstall: boolean;
  /** The updater container is at work; a success ends with the restart of the server. */
  installing: boolean;
  /** Why the last installation ended without a restart. */
  installError: string | null;
}
