import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { FileInfoCacheRepository } from '../adapters/qq/file-info-cache.js';
import type { NewMessageMedia } from '../db/messages.js';
import { mediaItems } from '../db/schema.js';
import {
  addAccount,
  addGroup,
  handle,
  insert,
  msgCounter,
  NOW,
  repo,
} from '../test-harness/db-fixture.js';
import { MessageMediaRepository } from './message-media.js';
import { DESCRIBE_TOO_LARGE_ERROR, MediaItemRepository } from './repository.js';
import type { MediaAnalysis } from './types.js';

describe('media', () => {
  const ID_A = 'aaaaaaaa11111111aaaaaaaa11111111';
  const ID_A2 = 'aaaaaaaa22222222aaaaaaaa22222222';

  function stored(contentId: string) {
    return {
      contentId,
      hashType: 'md5' as const,
      mediaKind: 'image' as const,
      mimeType: 'image/png',
      relativePath: `objects/${contentId.slice(0, 2)}/${contentId}.png`,
      byteSize: 10,
      now: NOW,
    };
  }

  const mediaItemOf = (contentId: string) => new MediaItemRepository(handle).get(contentId);

  it('resolves content-id prefixes only among media seen in the view', () => {
    const acc = addAccount();
    const g1 = { groupId: addGroup(acc, 'g1'), accountId: acc };
    const g2 = { groupId: addGroup(acc, 'g2'), accountId: acc };
    const mediaRepo = new MediaItemRepository(handle);
    mediaRepo.upsertMediaItem(stored(ID_A));
    mediaRepo.upsertMediaItem(stored(ID_A2));
    const ok = (contentId: string): NewMessageMedia => ({
      ordinal: 0,
      kind: 'image',
      contentId,
      status: 'ok',
      updatedAt: NOW,
    });
    insert(g2, {}, [ok(ID_A)]);

    expect(repo.resolveMediaPrefixInView(g1, 'aaaaaaaa')).toEqual({ kind: 'not_found' });
    expect(repo.resolveMediaPrefixInView(g2, 'aaaaaaaa')).toEqual({
      kind: 'found',
      contentId: ID_A,
    });

    insert(g2, {}, [ok(ID_A2)]);
    expect(repo.resolveMediaPrefixInView(g2, 'aaaaaaaa')).toEqual({ kind: 'ambiguous', count: 2 });
    expect(repo.resolveMediaPrefixInView(g2, 'aaaaaaaa2')).toMatchObject({ contentId: ID_A2 });

    // Whether a file is still stored is not the resolver's question.
    insert(g1, {}, [ok('bbbbbbbb00000000bbbbbbbb00000000')]);
    expect(repo.resolveMediaPrefixInView(g1, 'bbbbbbbb')).toEqual({
      kind: 'found',
      contentId: 'bbbbbbbb00000000bbbbbbbb00000000',
    });
    expect(() => repo.resolveMediaPrefixInView(g1, 'zz%')).toThrow();
  });

  it('records download results and lists pending rows', () => {
    const acc = addAccount();
    const view = { groupId: addGroup(acc, 'g1'), accountId: acc };
    const mediaRepo = new MediaItemRepository(handle);
    const downloads = new MessageMediaRepository(handle);
    const msg = insert(view, {}, [
      {
        ordinal: 0,
        kind: 'image',
        status: 'pending',
        downloadUrl: 'https://example.invalid/a',
        updatedAt: NOW,
      },
      { ordinal: 1, kind: 'card', status: 'skipped', label: '卡片', updatedAt: NOW },
    ]);
    expect(downloads.listPending()).toMatchObject([
      { messageId: msg.id, ordinal: 0, messageCreatedAt: NOW + msgCounter },
    ]);
    mediaRepo.upsertMediaItem(stored(ID_A));
    downloads.setMessageMediaResult(msg.id, 0, { status: 'ok', contentId: ID_A, now: NOW + 5 });
    expect(downloads.listPending()).toEqual([]);
    const media = repo.listMedia([msg.id]).get(msg.id);
    expect(media?.map((m) => [m.ordinal, m.status, m.contentId, m.downloadUrl])).toEqual([
      [0, 'ok', ID_A, null],
      [1, 'skipped', null, null],
    ]);
    mediaRepo.upsertMediaItem({ ...stored(ID_A), now: NOW + 100 });
    expect(mediaItemOf(ID_A)).toMatchObject({ lastSeenAt: NOW + 100, createdAt: NOW });
  });

  it('says whether an upsert created the item, and restores an evicted file as a source', () => {
    const mediaRepo = new MediaItemRepository(handle);
    expect(mediaRepo.upsertMediaItem({ ...stored(ID_A), width: 3, height: 4 })).toEqual({
      created: true,
    });
    expect(mediaItemOf(ID_A)).toMatchObject({
      origin: 'source',
      describeStatus: 'none',
      describeHeadsJson: '[]',
      width: 3,
      height: 4,
      evictedAt: null,
    });

    // The cache removed the file of an item that was written as a rendition.
    handle.db
      .update(mediaItems)
      .set({ origin: 'rendition', filePath: null, evictedAt: NOW + 1 })
      .where(eq(mediaItems.contentId, ID_A))
      .run();
    expect(
      mediaRepo.upsertMediaItem({ ...stored(ID_A), byteSize: 12, width: 9, now: NOW + 2 }),
    ).toEqual({ created: false });
    expect(mediaItemOf(ID_A)).toMatchObject({
      origin: 'source',
      filePath: `objects/aa/${ID_A}.png`,
      byteSize: 12,
      evictedAt: null,
      lastSeenAt: NOW + 2,
      createdAt: NOW,
      width: 3,
    });

    // A present file is left alone.
    mediaRepo.upsertMediaItem({ ...stored(ID_A), relativePath: 'objects/elsewhere', now: NOW + 3 });
    expect(mediaItemOf(ID_A)).toMatchObject({
      filePath: `objects/aa/${ID_A}.png`,
      byteSize: 12,
      lastSeenAt: NOW + 3,
    });
  });

  it('records an analysis and corrects picture kinds, leaving her sticker rows alone', () => {
    const acc = addAccount();
    const view = { groupId: addGroup(acc, 'g1'), accountId: acc };
    const mediaRepo = new MediaItemRepository(handle);
    mediaRepo.upsertMediaItem({ ...stored(ID_A), width: 640, height: 480 });
    const row = (kind: string, ordinal: number): NewMessageMedia => ({
      ordinal,
      kind,
      contentId: ID_A,
      status: 'ok',
      updatedAt: NOW,
    });
    const inbound = insert(view, {}, [row('image', 0), row('gif', 1)]);
    const own = insert(view, { direction: 'out', userId: null }, [row('sticker', 0)]);
    const analysis = {
      width: 120,
      height: 90,
      frameCount: 12,
      durationMs: null,
      dhashHex: '0f0f0f0f0f0f0f0f',
      avgRgb: [10, 20, 30] as const,
      greyStdev: 21.5,
      videoCodec: null,
      error: null,
      unsupported: false,
      retryAtStartup: false,
    };
    mediaRepo.recordAnalysis(ID_A, analysis, NOW + 10);
    expect(mediaItemOf(ID_A)).toMatchObject({
      mediaKind: 'gif',
      width: 120,
      height: 90,
      frameCount: 12,
      dhashHex: '0f0f0f0f0f0f0f0f',
      avgRgbJson: '[10,20,30]',
      greyStdev: 21.5,
      analysisError: null,
      analyzedAt: NOW + 10,
      describeStatus: 'none',
    });
    const kinds = () => {
      const media = repo.listMedia([inbound.id, own.id]);
      return [...(media.get(inbound.id) ?? []), ...(media.get(own.id) ?? [])].map((m) => m.kind);
    };
    expect(kinds()).toEqual(['gif', 'gif', 'sticker']);

    // One frame: an image, everywhere but her sticker row. A failed probe keeps the size.
    mediaRepo.recordAnalysis(
      ID_A,
      {
        ...analysis,
        width: null,
        height: null,
        frameCount: 1,
        dhashHex: null,
        avgRgb: null,
        greyStdev: null,
        error: 'pixel_limit',
        unsupported: true,
      },
      NOW + 20,
    );
    expect(mediaItemOf(ID_A)).toMatchObject({
      mediaKind: 'image',
      width: 120,
      height: 90,
      dhashHex: null,
      avgRgbJson: null,
      analysisError: 'pixel_limit',
      describeStatus: 'unsupported',
    });
    expect(kinds()).toEqual(['image', 'image', 'sticker']);

    // Retried at startup: analyzed_at stays null; an unknown frame count changes no kind.
    const video = 'cccccccc11111111cccccccc11111111cccccccc11111111cccccccc11111111';
    mediaRepo.upsertMediaItem({
      ...stored(video),
      hashType: 'sha256',
      mediaKind: 'video',
      mimeType: 'video/mp4',
    });
    mediaRepo.recordAnalysis(
      video,
      { ...analysis, frameCount: null, error: 'ffmpeg_missing', retryAtStartup: true },
      NOW + 30,
    );
    expect(mediaItemOf(video)).toMatchObject({
      mediaKind: 'video',
      analyzedAt: null,
      analysisError: 'ffmpeg_missing',
      describeStatus: 'none',
    });
    expect(() => mediaRepo.recordAnalysis('dddd', analysis, NOW)).toThrow(/unknown media/);
  });

  it('lifts an unsupported state an analysis set once a later analysis passes', () => {
    const mediaRepo = new MediaItemRepository(handle);
    const passed: MediaAnalysis = {
      width: 120,
      height: 90,
      frameCount: 1,
      durationMs: null,
      dhashHex: '0f0f0f0f0f0f0f0f',
      avgRgb: [10, 20, 30],
      greyStdev: 21.5,
      videoCodec: null,
      error: null,
      unsupported: false,
      retryAtStartup: false,
    };
    const refused: MediaAnalysis = {
      ...passed,
      dhashHex: null,
      error: 'pixel_limit',
      unsupported: true,
    };
    const status = (id: string) => mediaItemOf(id)?.describeStatus;
    const seed = (id: string, patch: Partial<typeof mediaItems.$inferInsert> = {}) => {
      mediaRepo.upsertMediaItem(stored(id));
      if (Object.keys(patch).length === 0) return;
      handle.db.update(mediaItems).set(patch).where(eq(mediaItems.contentId, id)).run();
    };

    // Never described: back to 'none', so it is described like a new picture.
    seed(ID_A);
    mediaRepo.recordAnalysis(ID_A, refused, NOW + 1);
    expect(status(ID_A)).toBe('unsupported');
    mediaRepo.recordAnalysis(ID_A, passed, NOW + 2);
    expect(mediaItemOf(ID_A)).toMatchObject({
      describeStatus: 'none',
      analysisError: null,
      analyzedAt: NOW + 2,
    });

    // Described before the refusal: 'ok' again; a failed attempt with no text: 'failed' again.
    seed(ID_A2, { describeStatus: 'ok', autoDescription: '一只猫' });
    mediaRepo.recordAnalysis(ID_A2, refused, NOW + 1);
    mediaRepo.recordAnalysis(ID_A2, passed, NOW + 2);
    expect(status(ID_A2)).toBe('ok');
    const failed = 'aaaaaaaa33333333aaaaaaaa33333333';
    seed(failed, { describeStatus: 'failed', describeError: 'timeout', describeFailedAt: NOW });
    mediaRepo.recordAnalysis(failed, refused, NOW + 1);
    mediaRepo.recordAnalysis(failed, passed, NOW + 2);
    expect(status(failed)).toBe('failed');

    // A copy too large to describe was refused by describing, and stays refused.
    const video = 'cccccccc22222222cccccccc22222222cccccccc22222222cccccccc22222222';
    seed(video, {
      hashType: 'sha256',
      mediaKind: 'video',
      mimeType: 'video/mp4',
      describeStatus: 'unsupported',
      describeError: DESCRIBE_TOO_LARGE_ERROR,
    });
    mediaRepo.recordAnalysis(video, { ...passed, frameCount: null, videoCodec: 'hevc' }, NOW + 2);
    expect(status(video)).toBe('unsupported');

    // An analysis put off to the next start decides nothing, and leaves an earlier one in place.
    const ffmpegMissing: MediaAnalysis = {
      ...passed,
      width: null,
      height: null,
      frameCount: null,
      dhashHex: null,
      avgRgb: null,
      greyStdev: null,
      error: 'ffmpeg_missing',
      retryAtStartup: true,
    };
    const deferred = 'cccccccc33333333cccccccc33333333cccccccc33333333cccccccc33333333';
    seed(deferred, { hashType: 'sha256', mediaKind: 'video', mimeType: 'video/mp4' });
    mediaRepo.recordAnalysis(deferred, ffmpegMissing, NOW + 1);
    expect(mediaItemOf(deferred)).toMatchObject({
      describeStatus: 'none',
      analysisError: 'ffmpeg_missing',
      analyzedAt: null,
    });
    mediaRepo.recordAnalysis(
      deferred,
      { ...refused, frameCount: null, error: 'too_long' },
      NOW + 2,
    );
    mediaRepo.recordAnalysis(deferred, ffmpegMissing, NOW + 3);
    expect(mediaItemOf(deferred)).toMatchObject({
      describeStatus: 'unsupported',
      analysisError: 'too_long',
      analyzedAt: NOW + 2,
      width: 120,
    });
  });

  it('expires file_info cache entries, except ones without expiry', () => {
    const acc = addAccount();
    const cache = new FileInfoCacheRepository(handle);
    const key = { accountId: acc, chatType: 'group' as const, targetId: 'g-open', contentId: ID_A };
    cache.put(key, { fileInfo: 'FI1', expiresAt: NOW + 1000, now: NOW });
    expect(cache.get(key, NOW + 999)).toBe('FI1');
    expect(cache.get(key, NOW + 1000)).toBeNull();
    cache.put(key, { fileInfo: 'FI2', expiresAt: NOW + 1000, now: NOW });
    cache.put(key, { fileInfo: 'FI3', expiresAt: null, now: NOW });
    expect(cache.get(key, NOW + 10_000_000_000)).toBe('FI3');
    cache.delete(key);
    expect(cache.get(key, NOW)).toBeNull();
  });
});
