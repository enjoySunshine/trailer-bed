import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  InvalidFileError,
  parseBuffer,
  parseFile,
  UnsupportedFeatureError,
  updateBuffer,
  updateFile
} from '../lib/index.js';
import { detectFormat } from '../lib/write/core/detect.js';
import { openSource } from '../lib/write/core/source.js';
import { samplePath } from './helpers/util.js';

const matroskaSamples = path.join(samplePath, 'matroska');
const mkaPath = path.join(matroskaSamples, '02 - Poxfil - Solid Ground (5 sec).mka');
const webmPath = path.join(matroskaSamples, '02 - Poxfil - Solid Ground (5 sec).opus.webm');

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

async function sample(filePath: string): Promise<Uint8Array> {
  return new Uint8Array(await readFile(filePath));
}

/** Element IDs and sizes of every Segment child, for byte-level preservation checks. */
interface SegmentLayout {
  segmentStart: number;
  segmentDataStart: number;
  segmentSizeLength: number;
  segmentEnd: number;
  children: Array<{ id: number; start: number; end: number; dataStart: number }>;
}

function vintLength(first: number, maximum: number): number {
  let mask = 0x80;
  let length = 1;
  while ((first & mask) === 0) {
    mask >>= 1;
    length++;
  }
  if (length > maximum) {
    throw new Error('Invalid EBML variable-length integer');
  }
  return length;
}

function readHeader(bytes: Uint8Array, offset: number): { id: number; start: number; dataStart: number; end: number } {
  const idLength = vintLength(bytes[offset], 4);
  const sizeLength = vintLength(bytes[offset + idLength], 8);
  let id = 0;
  for (let index = 0; index < idLength; index++) {
    id = id * 256 + bytes[offset + index];
  }
  const valueMask = 0xff >> sizeLength;
  let size = bytes[offset + idLength] & valueMask;
  for (let index = 1; index < sizeLength; index++) {
    size = size * 256 + bytes[offset + idLength + index];
  }
  const dataStart = offset + idLength + sizeLength;
  return { id, start: offset, dataStart, end: dataStart + size };
}

function layout(bytes: Uint8Array): SegmentLayout {
  const ebml = readHeader(bytes, 0);
  const segment = readHeader(bytes, ebml.end);
  const children: SegmentLayout['children'] = [];
  let offset = segment.dataStart;
  while (offset < segment.end) {
    const child = readHeader(bytes, offset);
    children.push(child);
    offset = child.end;
  }
  return {
    segmentStart: segment.start,
    segmentDataStart: segment.dataStart,
    segmentSizeLength: segment.dataStart - segment.start - 4,
    segmentEnd: segment.end,
    children
  };
}

function segmentChildren(bytes: Uint8Array): SegmentLayout['children'] {
  return layout(bytes).children;
}

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Every Segment child except the Tags elements, byte for byte. */
function payloadDigests(bytes: Uint8Array): string[] {
  return segmentChildren(bytes)
    .filter(child => child.id !== 0x1254c367)
    .map(child => digest(bytes.subarray(child.start, child.end)));
}

describe('Matroska writing', () => {
  it('routes both EBML document types to the writer', async () => {
    for (const filePath of [mkaPath, webmPath]) {
      const source = await openSource(await sample(filePath));
      try {
        expect(await detectFormat(source)).toBe('matroska');
      } finally {
        await source.close();
      }
    }
  });

  it.each([
    ['mka', mkaPath, 'EBML/matroska', 'AAC', 5.015511474],
    ['webm', webmPath, 'EBML/webm', 'OPUS', 5.006509896]
  ])(
    'renames the title in %s without moving any payload bytes',
    async (_kind, filePath, container, codec, duration) => {
      const input = await sample(filePath);
      const before = payloadDigests(input);
      const output = await updateBuffer(input, { title: '实心地平线' });
      const metadata = await parseBuffer(output);
      expect(metadata.format.container).toBe(container);
      expect(metadata.format.codec).toBe(codec);
      expect(metadata.format.duration).toBe(duration);
      expect(metadata.common.title).toBe('实心地平线');
      expect(metadata.common.artist).toBe('Poxfil');
      expect(payloadDigests(output)).toEqual(before);
    }
  );

  it('retains the mka album, label, track numbers and MusicBrainz identifiers', async () => {
    const output = await updateBuffer(await sample(mkaPath), { title: '实心地平线' });
    const { common } = await parseBuffer(output);
    expect(common).toMatchObject({
      title: '实心地平线',
      artist: 'Poxfil',
      album: 'netBloc, Volume 13: Color in a World of Monochrome',
      trackNumber: 2,
      trackTotal: 10,
      labels: ['blocSonic'],
      mbRecordingId: '209dbf50-509d-4ac3-aec5-e96da99dfdd9',
      mbReleaseId: 'abf39f57-0b01-4b51-9c1e-b21e8ada5091'
    });
  });

  it('retains the webm album, track numbers, title alias and artist', async () => {
    const output = await updateBuffer(await sample(webmPath), { title: '实心地平线' });
    const { common } = await parseBuffer(output);
    // Both the album-level TITLE and the track-level TITLE must be updated,
    // otherwise the album name would resolve to the old English title.
    expect(common.title).toBe('实心地平线');
    expect(common.album).toBe('netBloc, Volume 13: Color in a World of Monochrome');
    expect(common.artist).toBe('Poxfil');
    expect(common.trackNumber).toBe(2);
    expect(common.trackTotal).toBe(10);
  });

  it('writes a new title into the mka within a 5.015511474 second duration', async () => {
    for (const title of ['实心地平线', 'Solid Ground rewritten', '']) {
      const output = await updateBuffer(await sample(mkaPath), { title });
      const { format, common } = await parseBuffer(output);
      expect(format.duration).toBe(5.015511474);
      expect(common.title ?? '').toBe(title);
    }
  });

  it('writes a new title into the webm within a 5.006509896 second duration', async () => {
    for (const title of ['实心地平线', 'Solid Ground rewritten', '']) {
      const output = await updateBuffer(await sample(webmPath), { title });
      const { format, common } = await parseBuffer(output);
      expect(format.duration).toBe(5.006509896);
      expect(common.title ?? '').toBe(title);
    }
  });

  it('round-trips the supported common fields', async () => {
    const input = await sample(mkaPath);
    const output = await updateBuffer(input, {
      artist: 'New Artist',
      artistSort: 'New Artist Sort',
      albumArtist: 'New Album Artist',
      album: 'New Album',
      date: '2026-01-02',
      originalDate: '1999-01-01',
      composers: ['Composer A', 'Composer B'],
      labels: ['blocSonic', 'Other label'],
      genres: ['Jazz', 'Soul'],
      encodedBy: 'New encoder',
      encoderSettings: '--bitrate 128',
      track: { no: 3, of: 12 },
      disk: { no: 1, of: 2 }
    });
    const metadata = await parseBuffer(output);
    expect(metadata.common).toMatchObject({
      artist: 'New Artist',
      artistSort: 'New Artist Sort',
      albumArtist: 'New Album Artist',
      album: 'New Album',
      date: '2026-01-02',
      originalDate: '1999-01-01',
      composers: ['Composer A', 'Composer B'],
      labels: ['blocSonic', 'Other label'],
      genres: ['Jazz', 'Soul'],
      encodedBy: 'New encoder',
      encoderSettings: '--bitrate 128',
      trackNumber: 3,
      trackTotal: 12,
      discNumber: 1,
      discTotal: 2
    });
    expect(payloadDigests(output)).toEqual(payloadDigests(input));
  });

  it('clears tags when set to null', async () => {
    const output = await updateBuffer(await sample(mkaPath), {
      title: null,
      artist: null,
      album: null,
      track: null,
      labels: null,
      mbRecordingId: null,
      mbReleaseId: null
    });
    const metadata = await parseBuffer(output);
    expect(metadata.common.title).toBeUndefined();
    expect(metadata.common.artist).toBeUndefined();
    expect(metadata.common.album).toBeUndefined();
    expect(metadata.common.trackNumber).toBeUndefined();
    expect(metadata.common.labels).toBeUndefined();
    expect(metadata.common.mbRecordingId).toBeUndefined();
    expect(metadata.common.mbReleaseId).toBeUndefined();
    expect(metadata.format.duration).toBe(5.015511474);
  });

  it('supports a partial track update without losing the embedded total', async () => {
    const input = await sample(mkaPath);
    const output = await updateBuffer(input, { trackNumber: 5 });
    expect((await parseBuffer(output)).common).toMatchObject({ trackNumber: 5, trackTotal: 10 });
    const onlyTotal = await updateBuffer(input, { trackTotal: 12 });
    expect((await parseBuffer(onlyTotal)).common).toMatchObject({ trackNumber: 2, trackTotal: 12 });
  });

  it('supports native Matroska fields', async () => {
    const output = await updateBuffer(await sample(mkaPath), {
      native: { 'track:TITLE': 'Native title', 'album:MUSICBRAINZ_ALBUMID': 'native-album-id' }
    });
    const metadata = await parseBuffer(output);
    expect(metadata.common.title).toBe('Native title');
    expect(metadata.native.matroska?.some(tag => tag.id === 'track:TITLE' && tag.value === 'Native title')).toBe(true);
    expect(metadata.native.matroska?.some(tag => tag.id === 'track:MUSICBRAINZ_ALBUMID')).toBe(true);
  });

  it('writes into a file atomically, supports dry runs and leaves no temporary file', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'matroska-editor-'));
    temporaryDirectories.push(directory);
    const filePath = path.join(directory, 'sample.mka');
    const original = await sample(mkaPath);
    await writeFile(filePath, original);

    const dry = await updateFile(filePath, { title: 'Dry' }, { dryRun: true });
    expect(dry.format).toBe('matroska');
    expect(dry.bytesWritten).toBeGreaterThan(0);
    expect(await readFile(filePath)).toEqual(Buffer.from(original));

    const result = await updateFile(filePath, { title: '实心地平线' });
    expect(result).toMatchObject({ format: 'matroska', atomic: true, paddingBytes: 0 });
    expect((await parseFile(filePath)).common.title).toBe('实心地平线');

    const entries = await import('node:fs/promises').then(fs => fs.readdir(directory));
    expect(entries.filter(entry => entry.endsWith('.tmp'))).toHaveLength(0);
  });

  it('supports non-atomic file updates and backups', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'matroska-editor-'));
    temporaryDirectories.push(directory);
    const filePath = path.join(directory, 'sample.webm');
    const original = await sample(webmPath);
    await writeFile(filePath, original);

    const result = await updateFile(filePath, { title: 'In place' }, { atomic: false, backup: true });
    expect(result.atomic).toBe(false);
    expect(await readFile(`${filePath}.bak`)).toEqual(Buffer.from(original));
    expect((await parseFile(filePath)).common.title).toBe('In place');
    expect((await parseFile(filePath)).format.duration).toBe(5.006509896);
  });

  it('returns zero bytes when a patch changes nothing', async () => {
    const input = await sample(mkaPath);
    const output = await updateBuffer(input, {});
    const result = await updateFile(await writeSample('noop.mka', input), { title: 'Solid Ground' });
    expect((await parseBuffer(output)).common.title).toBe('Solid Ground');
    expect(result.bytesWritten).toBe(0);
  });

  async function writeSample(name: string, bytes: Uint8Array): Promise<string> {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'matroska-editor-'));
    temporaryDirectories.push(directory);
    const filePath = path.join(directory, name);
    await writeFile(filePath, bytes);
    return filePath;
  }

  it('adds a Tags element to a file without tags', async () => {
    const input = removeTagsFromMka(await sample(mkaPath));
    const output = await updateBuffer(input, { title: 'Added title' });
    expect((await parseBuffer(output)).common.title).toBe('Added title');
    expect(payloadDigests(output)).toEqual(payloadDigests(input));
  });

  it('rejects unsupported common fields, invalid values and options', async () => {
    const input = await sample(mkaPath);
    await expect(updateBuffer(input, { picture: [] })).rejects.toBeInstanceOf(UnsupportedFeatureError);
    await expect(
      updateBuffer(input, { picture: [{ format: 'image/png', data: Uint8Array.of(1) }] })
    ).rejects.toBeInstanceOf(UnsupportedFeatureError);
    await expect(updateBuffer(input, { comments: 'Comment' })).rejects.toBeInstanceOf(UnsupportedFeatureError);
    await expect(updateBuffer(input, { chapters: [] })).rejects.toBeInstanceOf(UnsupportedFeatureError);
    await expect(updateBuffer(input, { title: 'x' }, { padding: 10 })).rejects.toBeInstanceOf(UnsupportedFeatureError);
    await expect(updateBuffer(input, { trackNumber: -1 })).rejects.toThrow();
    await expect(updateBuffer(input, { genres: [1] as never })).rejects.toThrow();
    // Unsupported fields may still be cleared without effect.
    await expect(updateBuffer(input, { comments: null })).resolves.toBeInstanceOf(Uint8Array);
  });

  it('rejects a length-changing edit when a Segment element follows the tags', async () => {
    // Growing a Tags element that is not the last child would invalidate any
    // SeekHead/Cues offsets that follow it, so the writer refuses such layouts.
    const input = appendVoidAfterTags(await sample(mkaPath));
    const unchanged = await updateBuffer(input, { title: 'Solid Ground' });
    expect((await parseBuffer(unchanged)).common.title).toBe('Solid Ground');
    await expect(updateBuffer(input, { title: '实心地平线' })).rejects.toBeInstanceOf(UnsupportedFeatureError);
  });

  it('rejects malformed or unsupported EBML containers', async () => {
    const input = await sample(mkaPath);
    await expect(updateBuffer(Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3]), { title: 'x' })).rejects.toBeInstanceOf(
      InvalidFileError
    );
    // An unknown-size Segment cannot be addressable by a length-preserving rewrite.
    const unknownSize = Uint8Array.from(input);
    unknownSize.fill(0xff, 45, 52);
    await expect(updateBuffer(unknownSize, { title: 'x' })).rejects.toBeInstanceOf(UnsupportedFeatureError);
    // A non-Matroska EBML document type is rejected.
    const shifted = Uint8Array.from(input);
    const docType = Buffer.from(shifted).indexOf(Buffer.from('matroska'));
    shifted[docType] = 'x'.charCodeAt(0);
    await expect(updateBuffer(shifted, { title: 'x' })).rejects.toBeInstanceOf(UnsupportedFeatureError);
  });
});

/** Append a Void element after the Tags element, so the tags are no longer the last Segment child. */
function appendVoidAfterTags(input: Uint8Array): Uint8Array {
  const { segmentDataStart, segmentSizeLength, children } = layout(input);
  const tags = children.find(child => child.id === 0x1254c367);
  if (!tags) {
    throw new Error('Sample without tags');
  }
  const voidElement = Uint8Array.of(0xec, 0x82, 0x00, 0x00);
  const output = Buffer.concat([
    Buffer.from(input.subarray(0, tags.end)),
    Buffer.from(voidElement),
    Buffer.from(input.subarray(tags.end))
  ]);
  const sizeOffset = segmentDataStart - segmentSizeLength;
  let value = (1n << BigInt(7 * segmentSizeLength)) | BigInt(output.length - segmentDataStart);
  for (let index = segmentSizeLength - 1; index >= 0; index--) {
    output[sizeOffset + index] = Number(value & 0xffn);
    value >>= 8n;
  }
  return new Uint8Array(output);
}

/** Remove every Tags element from a Matroska Segment and shorten the Segment size accordingly. */
function removeTagsFromMka(input: Uint8Array): Uint8Array {
  const { segmentDataStart, segmentSizeLength, children } = layout(input);
  const tags = children.find(child => child.id === 0x1254c367);
  if (!tags) {
    return input;
  }
  const _removed = tags.end - tags.start;
  const output = Buffer.concat([Buffer.from(input.subarray(0, tags.start)), Buffer.from(input.subarray(tags.end))]);
  // Rewrite the Segment size field (its width is retained) to the reduced payload length.
  const sizeOffset = segmentDataStart - segmentSizeLength;
  let value = (1n << BigInt(7 * segmentSizeLength)) | BigInt(output.length - segmentDataStart);
  for (let index = segmentSizeLength - 1; index >= 0; index--) {
    output[sizeOffset + index] = Number(value & 0xffn);
    value >>= 8n;
  }
  return new Uint8Array(output);
}
