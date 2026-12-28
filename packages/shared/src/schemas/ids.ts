import { z } from 'zod';

/** Matches ids from newId('ent'): the prefix plus 16 lowercase hex characters. */
export const entityIdSchema = z.string().regex(/^ent_[0-9a-f]{16}$/);
