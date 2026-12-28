import { describe, expect, it } from 'vitest';
import {
  INITIAL_MEDIA_VIEW,
  type MediaView,
  mediaListCount,
  mediaViewReducer,
  sizeText,
} from './media-view.js';

const VIDEO = 'a'.repeat(32);

function selected(): MediaView {
  return mediaViewReducer(INITIAL_MEDIA_VIEW, { type: 'select', contentId: VIDEO });
}

describe('mediaViewReducer', () => {
  it('drops the selection when a filter changes', () => {
    expect(selected().selectedId).toBe(VIDEO);
    for (const filters of [
      { kind: 'image' },
      { state: 'manual' },
      { cached: 'no' },
      { search: '猫' },
    ] as const) {
      expect(mediaViewReducer(selected(), { type: 'filter', filters })).toEqual({
        filters: { ...INITIAL_MEDIA_VIEW.filters, ...filters },
        selectedId: null,
      });
    }
  });

  it('keeps the selection when a filter is set to the value it has', () => {
    const view = selected();
    expect(mediaViewReducer(view, { type: 'filter', filters: { search: '' } })).toBe(view);
    expect(mediaViewReducer(view, { type: 'filter', filters: { kind: 'all' } })).toBe(view);
  });
});

describe('sizeText', () => {
  const item = { width: 640, height: 480, frameCount: null, durationMs: null };

  it('gives a still picture its size alone, though it has one frame', () => {
    expect(sizeText({ ...item, mediaKind: 'image', frameCount: 1 })).toBe('640×480');
  });

  it('counts the frames of an animation', () => {
    expect(sizeText({ ...item, mediaKind: 'gif', frameCount: 12, durationMs: 1200 })).toBe(
      '640×480 · 12 帧 · 1.2 秒',
    );
  });

  it('gives a video its length', () => {
    expect(sizeText({ ...item, mediaKind: 'video', durationMs: 65_000 })).toBe(
      '640×480 · 1 分 5 秒',
    );
    expect(sizeText({ ...item, mediaKind: 'video', width: null, height: null })).toBeNull();
  });
});

describe('mediaListCount', () => {
  it('counts the whole list only once every page is loaded', () => {
    expect(mediaListCount(50, true)).toBe('已加载 50');
    expect(mediaListCount(37, false)).toBe('37');
  });
});
