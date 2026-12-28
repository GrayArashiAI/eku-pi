import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { buildMjpegAvi } from './avi.js';

const hasFfprobe = spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;

async function jpegFrame(seed: number, width = 33, height = 21): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: { r: seed * 40, g: 255 - seed * 30, b: 90 } },
  })
    .jpeg({ quality: 80 })
    .toBuffer();
}

interface Chunk {
  id: string;
  offset: number;
  size: number;
  data: Buffer;
}

/** Reads the chunks of a RIFF list body, checking each is padded to an even length. */
function readChunks(buf: Buffer, start: number, end: number): Chunk[] {
  const chunks: Chunk[] = [];
  let at = start;
  while (at < end) {
    const id = buf.toString('ascii', at, at + 4);
    const size = buf.readUInt32LE(at + 4);
    chunks.push({ id, offset: at, size, data: buf.subarray(at + 8, at + 8 + size) });
    at += 8 + size + (size % 2);
  }
  expect(at).toBe(end);
  return chunks;
}

describe('buildMjpegAvi', () => {
  it('writes RIFF AVI 1.0 with even-padded chunks, a frame count and an idx1 index', async () => {
    const frames = [await jpegFrame(1), await jpegFrame(2), await jpegFrame(3)];
    // An odd-length frame exercises the pad byte.
    const odd = frames[1]?.length ?? 0;
    if (odd % 2 === 0) frames[1] = Buffer.concat([frames[1] as Buffer, Buffer.from([0xd9])]);
    const avi = buildMjpegAvi(frames, { width: 33, height: 21, fps: 1 });

    expect(avi.toString('ascii', 0, 4)).toBe('RIFF');
    expect(avi.readUInt32LE(4)).toBe(avi.length - 8);
    expect(avi.length % 2).toBe(0);
    expect(avi.toString('ascii', 8, 12)).toBe('AVI ');

    const top = readChunks(avi, 12, avi.length);
    expect(top.map((c) => c.id)).toEqual(['LIST', 'LIST', 'idx1']);
    const [hdrl, movi, idx1] = top as [Chunk, Chunk, Chunk];
    expect(hdrl.data.toString('ascii', 0, 4)).toBe('hdrl');
    const header = readChunks(avi, hdrl.offset + 12, hdrl.offset + 8 + hdrl.size);
    const avih = header[0] as Chunk;
    expect(avih.id).toBe('avih');
    expect(avih.size).toBe(56);
    expect(avih.data.readUInt32LE(0)).toBe(1_000_000); // one second per frame
    expect(avih.data.readUInt32LE(12) & 0x10).toBe(0x10); // AVIF_HASINDEX
    expect(avih.data.readUInt32LE(16)).toBe(3); // dwTotalFrames
    expect(avih.data.readUInt32LE(24)).toBe(1); // dwStreams
    expect(avih.data.readUInt32LE(32)).toBe(33);
    expect(avih.data.readUInt32LE(36)).toBe(21);
    const strl = header[1] as Chunk;
    expect(strl.data.toString('ascii', 0, 4)).toBe('strl');
    const [strh, strf] = readChunks(avi, strl.offset + 12, strl.offset + 8 + strl.size) as [
      Chunk,
      Chunk,
    ];
    expect(strh.data.toString('ascii', 0, 8)).toBe('vidsMJPG');
    expect(strh.data.readUInt32LE(20)).toBe(1); // dwScale
    expect(strh.data.readUInt32LE(24)).toBe(1); // dwRate
    expect(strh.data.readUInt32LE(32)).toBe(3); // dwLength
    expect(strf.data.toString('ascii', 16, 20)).toBe('MJPG');

    expect(movi.data.toString('ascii', 0, 4)).toBe('movi');
    const frameChunks = readChunks(avi, movi.offset + 12, movi.offset + 8 + movi.size);
    expect(frameChunks.map((c) => c.id)).toEqual(['00dc', '00dc', '00dc']);
    frameChunks.forEach((c, i) => {
      expect(c.data.equals(frames[i] as Buffer)).toBe(true);
    });

    // idx1 offsets count from the 'movi' form type.
    expect(idx1.size).toBe(48);
    const moviType = movi.offset + 8;
    frameChunks.forEach((c, i) => {
      expect(idx1.data.toString('ascii', i * 16, i * 16 + 4)).toBe('00dc');
      expect(idx1.data.readUInt32LE(i * 16 + 4)).toBe(0x10); // AVIIF_KEYFRAME
      expect(idx1.data.readUInt32LE(i * 16 + 8)).toBe(c.offset - moviType);
      expect(idx1.data.readUInt32LE(i * 16 + 12)).toBe(c.size);
    });
    expect(idx1.data.readUInt32LE(8)).toBe(4);
  });

  it('refuses no frames and sizes that are not positive integers', async () => {
    const frame = await jpegFrame(1);
    expect(() => buildMjpegAvi([], { width: 1, height: 1, fps: 1 })).toThrow();
    expect(() => buildMjpegAvi([frame], { width: 0, height: 21, fps: 1 })).toThrow();
    expect(() => buildMjpegAvi([frame], { width: 33, height: 21, fps: 0.5 })).toThrow();
  });

  describe.runIf(hasFfprobe)('with ffprobe', () => {
    it('reads as k frames at 1 fps', async () => {
      const frames = await Promise.all([1, 2, 3, 4, 5].map((s) => jpegFrame(s, 64, 48)));
      const avi = buildMjpegAvi(frames, { width: 64, height: 48, fps: 1 });
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-avi-'));
      try {
        const file = path.join(dir, 'anim.avi');
        fs.writeFileSync(file, avi);
        const probe = spawnSync(
          'ffprobe',
          [
            '-v',
            'error',
            '-count_frames',
            '-select_streams',
            'v:0',
            '-show_entries',
            'stream=codec_name,width,height,r_frame_rate,nb_read_frames',
            '-print_format',
            'json',
            file,
          ],
          { encoding: 'utf8' },
        );
        expect(probe.status).toBe(0);
        const stream = (JSON.parse(probe.stdout) as { streams: Array<Record<string, unknown>> })
          .streams[0];
        expect(stream).toMatchObject({
          codec_name: 'mjpeg',
          width: 64,
          height: 48,
          r_frame_rate: '1/1',
          nb_read_frames: '5',
        });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
