import fs from 'node:fs';
import { z } from 'zod';

/** The release's version, in the package.json of the repository root; the image has it as well. */
export const VERSION: string = z
  .looseObject({ version: z.string() })
  .parse(
    JSON.parse(fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')),
  ).version;
