import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { type DatabaseHandle, openDatabase } from './database.js';
import { urlCache } from './schema.js';
import { UrlCacheRepository } from './url-cache.js';

const NOW = 1_797_000_000_000;
const metaSchema = z.strictObject({ title: z.string(), views: z.number() });

let handle: DatabaseHandle;
let cache: UrlCacheRepository;

beforeEach(() => {
  handle = openDatabase(':memory:');
  cache = new UrlCacheRepository(handle);
});

afterEach(() => {
  handle.close();
});

describe('UrlCacheRepository', () => {
  it('reads a payload until it expires, under a versioned key', () => {
    cache.put('bili_meta', 'BV1xx411c7mD', { title: '视频', views: 3 }, NOW + 1000, NOW);
    expect(cache.get('bili_meta', 'BV1xx411c7mD', metaSchema, NOW)).toEqual({
      title: '视频',
      views: 3,
    });
    expect(cache.get('bili_meta', 'BV1xx411c7mD', metaSchema, NOW + 999)).not.toBeNull();
    expect(cache.get('bili_meta', 'BV1xx411c7mD', metaSchema, NOW + 1000)).toBeNull();
    expect(cache.get('bili_meta', 'BV1other', metaSchema, NOW)).toBeNull();
    // Kinds do not share keys.
    expect(cache.get('bili_card', 'BV1xx411c7mD', metaSchema, NOW)).toBeNull();
    expect(handle.db.select().from(urlCache).all()).toEqual([
      {
        cacheKey: 'bili_meta:v1:BV1xx411c7mD',
        payloadJson: '{"title":"视频","views":3}',
        expiresAt: NOW + 1000,
        createdAt: NOW,
      },
    ]);
  });

  it('replaces the payload of a key', () => {
    cache.put('b23_expand', 'abc', { title: 'a', views: 1 }, NOW + 10, NOW);
    cache.put('b23_expand', 'abc', { title: 'b', views: 2 }, NOW + 20, NOW + 5);
    expect(cache.get('b23_expand', 'abc', metaSchema, NOW + 15)).toEqual({ title: 'b', views: 2 });
    expect(handle.db.select().from(urlCache).all()).toMatchObject([
      { expiresAt: NOW + 20, createdAt: NOW + 5 },
    ]);
  });

  it('throws on a stored payload that fails its schema', () => {
    cache.put('bili_subtitles', 'BV1', { title: 'x' }, NOW + 1000, NOW);
    expect(() => cache.get('bili_subtitles', 'BV1', metaSchema, NOW)).toThrow();
    // An expired row is never parsed.
    expect(cache.get('bili_subtitles', 'BV1', metaSchema, NOW + 1000)).toBeNull();
    expect(() => cache.put('bili_meta', 'fn', () => 1, NOW + 1, NOW)).toThrow();
  });

  it('sweeps expired rows only', () => {
    cache.put('bili_meta', 'old', { title: 'a', views: 1 }, NOW - 1, NOW - 100);
    cache.put('bili_meta', 'edge', { title: 'b', views: 2 }, NOW, NOW - 100);
    cache.put('bili_meta', 'live', { title: 'c', views: 3 }, NOW + 1, NOW - 100);
    expect(cache.sweep(NOW)).toBe(2);
    expect(handle.db.select({ key: urlCache.cacheKey }).from(urlCache).all()).toEqual([
      { key: 'bili_meta:v1:live' },
    ]);
    expect(cache.sweep(NOW)).toBe(0);
  });
});
