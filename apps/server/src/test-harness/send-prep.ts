import pino from 'pino';
import type { DatabaseHandle } from '../db/database.js';
import { MediaFiles } from '../media/media-files.js';
import { SendPreparer } from '../media/send-prep.js';
import { FileMediaStore } from '../media/store.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { Clock } from '../util/clock.js';

/**
 * The production SendPreparer over a store in `mediaDir`. Only a WebP's head and a GIF over the
 * upload limit are read there, so a test that sends other small files may name a directory that
 * does not exist.
 */
export function createSendPreparer(opts: {
  handle: DatabaseHandle;
  settings: AppSettingsService;
  clock: Clock;
  mediaDir: string;
}): { sendPrep: SendPreparer; files: MediaFiles; store: FileMediaStore } {
  const logger = pino({ level: 'silent' });
  const store = new FileMediaStore(opts.mediaDir);
  const files = new MediaFiles({
    handle: opts.handle,
    store,
    settings: opts.settings,
    clock: opts.clock,
    logger,
  });
  const sendPrep = new SendPreparer({
    files,
    store,
    settings: opts.settings,
    clock: opts.clock,
    logger,
  });
  return { sendPrep, files, store };
}
