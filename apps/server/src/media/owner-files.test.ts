import { Readable } from 'node:stream';
import { withWorkspaceFiles } from '@eku-pi/shared';
import { pino } from 'pino';
import { expect, it } from 'vitest';
import { ownerFiles } from '../db/schema.js';
import type { PlaceFiles } from '../pi/sandbox-types.js';
import {
  addAccount,
  addEntity,
  addGroup,
  addModelGroup,
  addPersona,
  handle,
} from '../test-harness/db-fixture.js';
import { OwnerFiles } from './owner-files.js';

it('notes every file at once, and which of them the library has', async () => {
  const files: Record<string, { size: number; text: string }> = {
    'a.png': { size: 1, text: 'a' },
    'large.zip': { size: 20_000_001, text: '' },
    'empty.txt': { size: 0, text: '' },
    'unkept.png': { size: 1, text: 'unkept' },
  };
  const noted: string[] = [];
  const keeper = new OwnerFiles({
    handle,
    openPlace: () =>
      ({
        open: async (path: string) => {
          const file = files[path];
          if (!file) throw new Error('no such file');
          return { size: file.size, body: Readable.toWeb(Readable.from([Buffer.from(file.text)])) };
        },
      }) as unknown as PlaceFiles,
    library: {
      addFile: async (bytes) => {
        if (bytes.toString() === 'unkept') throw new Error('the disk is full');
        return `id of ${bytes}`;
      },
    },
    describer: { noteKept: ({ contentId }) => noted.push(contentId) },
    logger: pino({ level: 'silent' }),
  });
  const rows = () =>
    Object.fromEntries(
      handle.db
        .select()
        .from(ownerFiles)
        .all()
        .map((row) => [`${row.sentAt} ${row.path}`, row.contentId]),
    );

  // A chat that was deleted meanwhile.
  await keeper.keep('ent_gone', { text: withWorkspaceFiles('看', ['a.png']), at: 1 });
  expect(rows()).toEqual({});

  const accountId = addAccount();
  const entityId = addEntity(accountId, addGroup(accountId, 'g1'), addPersona(), addModelGroup());
  const text = withWorkspaceFiles('看', [...Object.keys(files), 'gone.txt']);
  const kept = keeper.keep(entityId, { text, at: 2 });
  const none = {
    '2 a.png': null,
    '2 large.zip': null,
    '2 empty.txt': null,
    '2 unkept.png': null,
    '2 gone.txt': null,
  };
  expect(rows()).toEqual(none);
  await kept;
  expect(rows()).toEqual({ ...none, '2 a.png': 'id of a' });
  expect(noted).toEqual(['id of a']);
});
