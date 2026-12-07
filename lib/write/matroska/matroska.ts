import { decodeUtf8 } from '../core/bytes.js';
import type { WriteChunk } from '../core/chunks.js';
import { InvalidFileError, UnsupportedFeatureError } from '../core/errors.js';
import type { ByteSource } from '../core/source.shared.js';
import type { WriteOptions } from '../core/types.js';
import type { InternalPatch } from '../mapping/common.js';
import { childrenOf, elementChunks, readElement } from './ebml.js';
import {
  applyCommonPatch,
  applyNativePatch,
  elementIds,
  parseTags,
  serializeTagsElement,
  type TagsModel
} from './tags.js';

const maxTagsBytes = 32 * 1024 * 1024;
const maxElements = 100_000;
const ebmlId = 0x1a45dfa3;
const docTypeId = 0x4282;

type SegmentPart = { kind: 'source'; offset: number; length: number } | { kind: 'bytes'; bytes: Uint8Array };

interface TagsEntry {
  partIndex: number;
  /** Original element offset; undefined when the file had no Tags element. */
  offset?: number;
  /** Original complete element length, header included. */
  length?: number;
  model: TagsModel;
}

function sameBytes(data: Uint8Array, other: Uint8Array): boolean {
  if (data.length !== other.length) {
    return false;
  }
  for (let index = 0; index < data.length; index++) {
    if (data[index] !== other[index]) {
      return false;
    }
  }
  return true;
}

function docTypeOf(payload: Uint8Array): string | undefined {
  for (const child of childrenOf(payload, 0)) {
    if (child.id === docTypeId) {
      return decodeUtf8(payload.subarray(child.dataOffset, child.dataEnd)).replace(/\0.*$/s, '');
    }
  }
  return undefined;
}

/**
 * Rebuild Matroska/WebM tag elements while every other Segment child (audio,
 * video, cues, info...) is copied as an unchanged source range.
 */
export async function buildMatroskaUpdate(
  source: ByteSource,
  patch: InternalPatch,
  options: WriteOptions
): Promise<{ format: 'matroska'; chunks: WriteChunk[]; paddingBytes: number }> {
  if (options.padding !== undefined) {
    throw new UnsupportedFeatureError('Matroska does not support padding');
  }
  if (options.replaceId3 || options.stripFlacId3) {
    throw new UnsupportedFeatureError('Matroska does not support ID3 options');
  }
  if (patch.chapters !== undefined) {
    throw new UnsupportedFeatureError('Matroska chapter writing is not supported');
  }

  const header = await readElement(source, 0);
  if (header.id !== ebmlId) {
    throw new InvalidFileError('Matroska file must start with an EBML header');
  }
  const headerPayload = await source.read(header.dataOffset, header.size);
  const docType = docTypeOf(headerPayload);
  if (docType !== 'matroska' && docType !== 'webm') {
    throw new UnsupportedFeatureError(`EBML document type '${docType ?? ''}' is not supported for writing`);
  }

  const segment = await readElement(source, header.dataEnd);
  if (segment.id !== elementIds.segment) {
    throw new InvalidFileError('Matroska EBML header is not followed by a Segment');
  }
  if (segment.size < 0) {
    throw new UnsupportedFeatureError('Unknown-size Matroska segments are not supported for writing');
  }
  if (segment.dataEnd !== source.size) {
    throw new UnsupportedFeatureError('Trailing data after the Matroska Segment is not supported for writing');
  }

  const parts: SegmentPart[] = [];
  const entries: TagsEntry[] = [];
  let scanBytes = 0;
  let count = 0;
  for (let offset = segment.dataOffset; offset < segment.dataEnd; ) {
    if (++count > maxElements) {
      throw new UnsupportedFeatureError('Matroska element count exceeds limit');
    }
    const element = await readElement(source, offset, segment.dataEnd);
    if (element.size < 0) {
      // The end of an unknown-size Cluster can only be found by decoding its blocks.
      throw new UnsupportedFeatureError('Unknown-size Matroska Cluster elements are not supported for writing');
    }
    if (element.id === elementIds.tags) {
      // Bound the one in-memory read; other Segment children stay source ranges.
      if (scanBytes + element.size > maxTagsBytes) {
        throw new UnsupportedFeatureError('Matroska tag data exceeds the 32 MiB write limit');
      }
      scanBytes += element.size;
      const payload = await source.read(element.dataOffset, element.size);
      entries.push({
        partIndex: parts.length,
        offset,
        length: element.dataEnd - offset,
        model: parseTags(payload, element.sizeLength)
      });
    }
    parts.push({ kind: 'source', offset, length: element.dataEnd - offset });
    offset = element.dataEnd;
  }

  if (entries.length === 0) {
    // Tags may appear anywhere in the Segment; a new one is appended at its end.
    parts.push({ kind: 'bytes', bytes: new Uint8Array(0) });
    entries.push({ partIndex: parts.length - 1, model: parseTags(new Uint8Array(0), 1) });
  }

  const models = entries.map(entry => entry.model);
  const commonChanged = applyCommonPatch(models, patch);
  const nativeChanged = applyNativePatch(models, patch.native ?? {});
  const addedTags = entries.some(entry => entry.offset === undefined);
  if (!commonChanged && !nativeChanged && !addedTags) {
    return { format: 'matroska', chunks: [{ source, offset: 0, length: source.size }], paddingBytes: 0 };
  }

  // A rewritten Tags element may change length; untouched ones keep their source range.
  // A growth or shrink before any following Segment child would invalidate
  // absolute SeekHead/Cues positions, so such layouts are not rewritten in place.
  for (const entry of entries) {
    const updated = serializeTagsElement(entry.model);
    if (entry.offset === undefined) {
      parts[entry.partIndex] = { kind: 'bytes', bytes: updated };
      continue;
    }
    const original = entry.length === undefined ? new Uint8Array(0) : await source.read(entry.offset, entry.length);
    if (original.length === updated.length && sameBytes(original, updated)) {
      continue;
    }
    if (entry.partIndex < parts.length - 1) {
      throw new UnsupportedFeatureError(
        'Matroska tag elements followed by other Segment elements cannot change length'
      );
    }
    parts[entry.partIndex] = { kind: 'bytes', bytes: updated };
  }

  const segmentChunks = elementChunks(
    elementIds.segment,
    parts.map(part => (part.kind === 'source' ? { source, offset: part.offset, length: part.length } : part.bytes)),
    segment.sizeLength
  );
  return {
    format: 'matroska',
    chunks: [{ source, offset: 0, length: header.dataEnd }, ...segmentChunks],
    paddingBytes: 0
  };
}
