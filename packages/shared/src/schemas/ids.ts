import { z } from 'zod';

/** Matches ids from newId('ent'): the prefix plus 16 lowercase hex characters. */
export const entityIdSchema = z.string().regex(/^ent_[0-9a-f]{16}$/);

/** The files every chat can read, and only the owner changes. No entity id reads like this. */
export const SHARED_PLACE = 'shared';

/** Whose files: the shared ones, or the workspace of a chat, by its entity id. */
export const placeSchema = z.union([z.literal(SHARED_PLACE), entityIdSchema]);
