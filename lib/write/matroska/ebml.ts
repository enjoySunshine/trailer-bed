import { concatBytes, encodeUtf8 } from '../core/bytes.js';
import type { WriteChunk } from '../core/chunks.js';
import { InvalidFileError } from '../core/errors.js';
import type { ByteSource } from '../core/source.shared.js';

/** Element ID and size are each encoded as an EBML variable-length integer. */
const maxHeaderLength = 12;

export interface EbmlElement {
  id: number;
  /** Offset of the element ID in the source. */
  headerOffset: number;
  /** Length of the complete element header. */
  headerLength: number;
  /** Length of the encoded size field. */
  sizeLength: number;
  /** Offset of the element payload. */
  dataOffset: number;
  /** End of the element payload. */
  dataEnd: number;
  /** Payload length, or -1 when the element has an unknown size. */
  size: number;
}

function vintLength(first: number, maximum: number, label: string): number {
  if (first === 0) {
    throw new InvalidFileError(`Invalid EBML ${label}`);
  }
  let mask = 0x80;
  let length = 1;
  while ((first & mask) === 0) {
    mask >>= 1;
    length++;
    if (length > maximum) {
      throw new InvalidFileError(`EBML ${label} exceeds maximum width`);
    }
  }
  return length;
}

function readIdValue(bytes: Uint8Array, offset: number, length: number): number {
  let value = 0;
  for (let index = 0; index < length; index++) {
    value = value * 256 + bytes[offset + index];
  }
  return value;
}

/**
 * Read an element header, bounding its payload by `limit` (the enclosing container end).
 */
export async function readElement(source: ByteSource, offset: number, limit = source.size): Promise<EbmlElement> {
  if (offset >= limit || limit > source.size) {
    throw new InvalidFileError(`Invalid EBML element offset: ${offset}`);
  }
  const header = await source.read(offset, Math.min(maxHeaderLength, limit - offset));
  const idLength = vintLength(header[0], 4, 'element ID');
  if (idLength >= header.length) {
    throw new InvalidFileError('Truncated EBML element header');
  }
  const sizeFirst = header[idLength];
  const sizeLength = vintLength(sizeFirst, 8, 'element size');
  if (idLength + sizeLength > header.length) {
    throw new InvalidFileError('Truncated EBML element header');
  }
  const id = readIdValue(header, 0, idLength);
  const valueMask = 0xff >> sizeLength;
  let unknown = (sizeFirst & valueMask) === valueMask;
  let size = sizeFirst & valueMask;
  for (let index = 1; index < sizeLength; index++) {
    const byte = header[idLength + index];
    unknown &&= byte === 0xff;
    size = size * 256 + byte;
  }
  if (unknown) {
    size = -1;
  }
  const dataOffset = offset + idLength + sizeLength;
  const dataEnd = size < 0 ? limit : dataOffset + size;
  if (size >= 0 && dataEnd > limit) {
    throw new InvalidFileError('EBML element exceeds its parent container');
  }
  return { id, headerOffset: offset, headerLength: idLength + sizeLength, sizeLength, dataOffset, dataEnd, size };
}

/** Encode an element ID at its natural width. */
export function encodeId(id: number): Uint8Array {
  let length = 1;
  while (length < 4 && id >= 2 ** (8 * length)) {
    length++;
  }
  if (id >= 2 ** 32 || id === 0) {
    throw new InvalidFileError(`Invalid EBML element ID: ${id}`);
  }
  const bytes = new Uint8Array(length);
  let value = id;
  for (let index = length - 1; index >= 0; index--) {
    bytes[index] = value & 0xff;
    value = Math.floor(value / 256);
  }
  return bytes;
}

function fitsSize(value: number, length: number): boolean {
  if (!Number.isSafeInteger(value) || value < 0) {
    return false;
  }
  // All value bits set is the reserved unknown-size marker.
  return length === 8 ? true : value <= 2 ** (7 * length) - 2;
}

/**
 * Encode an element size. When `preferred` is supplied, its width is retained
 * where the value fits, so headers of untrusted files stay stable.
 */
export function encodeSize(value: number, preferred = 1): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new InvalidFileError(`Invalid EBML element size: ${value}`);
  }
  let length = Math.max(1, Math.min(8, preferred));
  while (length <= 8 && !fitsSize(value, length)) {
    length++;
  }
  if (length > 8) {
    throw new InvalidFileError(`EBML element size exceeds 8 bytes: ${value}`);
  }
  const total = (BigInt(1) << BigInt(7 * length)) | BigInt(value);
  const bytes = new Uint8Array(length);
  let remaining = total;
  for (let index = length - 1; index >= 0; index--) {
    bytes[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return bytes;
}

/** Encode an unsigned EBML integer payload. */
export function uintBytes(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new InvalidFileError(`Invalid EBML unsigned integer: ${value}`);
  }
  if (value === 0) {
    return new Uint8Array(1);
  }
  const length = Math.ceil(Math.log2(value + 1) / 8) || 1;
  const bytes = new Uint8Array(length);
  let remaining = value;
  for (let index = length - 1; index >= 0; index--) {
    bytes[index] = remaining & 0xff;
    remaining = Math.floor(remaining / 256);
  }
  return bytes;
}

/** Build an element from in-memory and source-range chunk parts. */
export function elementChunks(id: number, parts: readonly WriteChunk[], preferredSizeLength?: number): WriteChunk[] {
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  return [concatBytes(encodeId(id), encodeSize(length, preferredSizeLength)), ...parts];
}

/** Build an element whose payload is a single byte array. */
export function elementBytes(id: number, payload: Uint8Array, preferredSizeLength?: number): Uint8Array {
  return concatBytes(encodeId(id), encodeSize(payload.length, preferredSizeLength), payload);
}

export function stringBytes(value: string): Uint8Array {
  return elementBytes(0x4487, encodeUtf8(value));
}

/** An element header located in an in-memory buffer. */
export interface BufferElement extends EbmlElement {
  /** Offset of the complete element end (dataEnd for known sizes). */
  end: number;
}

/** Read an element header from an in-memory buffer. */
export function readBufferElement(bytes: Uint8Array, offset: number, limit = bytes.length): BufferElement {
  if (offset >= limit || limit > bytes.length) {
    throw new InvalidFileError(`Invalid EBML element offset: ${offset}`);
  }
  if (limit - offset < 2) {
    throw new InvalidFileError('Truncated EBML element header');
  }
  const idLength = vintLength(bytes[offset], 4, 'element ID');
  if (offset + idLength >= limit) {
    throw new InvalidFileError('Truncated EBML element header');
  }
  const sizeFirst = bytes[offset + idLength];
  const sizeLength = vintLength(sizeFirst, 8, 'element size');
  if (offset + idLength + sizeLength > limit) {
    throw new InvalidFileError('Truncated EBML element header');
  }
  const id = readIdValue(bytes, offset, idLength);
  const valueMask = 0xff >> sizeLength;
  let unknown = (sizeFirst & valueMask) === valueMask;
  let size = sizeFirst & valueMask;
  for (let index = 1; index < sizeLength; index++) {
    const byte = bytes[offset + idLength + index];
    unknown &&= byte === 0xff;
    size = size * 256 + byte;
  }
  if (unknown) {
    throw new InvalidFileError('Unknown-size EBML elements are not supported in the tag area');
  }
  const dataOffset = offset + idLength + sizeLength;
  const dataEnd = dataOffset + size;
  if (dataEnd > limit) {
    throw new InvalidFileError('EBML element exceeds its parent container');
  }
  return {
    id,
    headerOffset: offset,
    headerLength: idLength + sizeLength,
    sizeLength,
    dataOffset,
    dataEnd,
    size,
    end: dataEnd
  };
}

/** Read the child elements of a known-size container in a buffer. */
export function childrenOf(bytes: Uint8Array, start: number, end = bytes.length): BufferElement[] {
  const children: BufferElement[] = [];
  let offset = start;
  while (offset < end) {
    const child = readBufferElement(bytes, offset, end);
    children.push(child);
    offset = child.end;
  }
  return children;
}
