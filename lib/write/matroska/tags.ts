import { concatBytes, decodeUtf8, encodeUtf8 } from '../core/bytes.js';
import { InvalidFileError, InvalidPatchError, UnsupportedFeatureError } from '../core/errors.js';
import { normalizeNumberPair } from '../core/patch.js';
import type { InternalPatch } from '../mapping/common.js';
import type { BufferElement } from './ebml.js';
import { childrenOf, elementBytes, readBufferElement, uintBytes } from './ebml.js';

export const elementIds = {
  tags: 0x1254c367,
  tag: 0x7373,
  target: 0x63c0,
  targetTypeValue: 0x68ca,
  targetType: 0x63ca,
  simpleTag: 0x67c8,
  tagName: 0x45a3,
  tagString: 0x4487,
  tagBinary: 0x4485,
  tagLanguage: 0x447a,
  tagLanguageIETF: 0x447b,
  tagDefault: 0x4484,
  segment: 0x18538067
} as const;

/** Matroska target levels. Absent or unknown targets are read as track level. */
export const TargetLevel = { track: 30, album: 50, edition: 60 } as const;

const levelByTargetType: Readonly<Record<number, number>> = { 10: 10, 20: 20, 30: 30, 40: 40, 50: 50, 60: 60, 70: 70 };
const levelByTargetTypeName: Readonly<Record<string, number>> = {
  shot: 10,
  scene: 20,
  track: 30,
  part: 40,
  album: 50,
  edition: 60,
  collection: 70
};

type ChildRole = 'name' | 'value' | 'language' | 'languageIETF' | 'default' | 'other';

interface SimpleChild {
  role: ChildRole;
  /** Original element when the child is preserved unchanged. */
  raw?: Uint8Array;
  /** Size-field width of the original element, retained when its value is rewritten. */
  sizeLength?: number;
  /** Replacement TagString text; `null` removes the child. */
  text?: string;
}

export interface SimpleTag {
  name: string;
  /** Size-field width of the original SimpleTag, retained when it is rewritten. */
  sizeLength?: number;
  children: SimpleChild[];
}

export interface TagNode {
  level: number;
  /** Original Target element bytes, preserved verbatim. */
  target?: Uint8Array;
  /** Size-field width of the original Tag element. */
  sizeLength?: number;
  simpleTags: SimpleTag[];
  /** Tag children other than Target and SimpleTag, preserved verbatim. */
  others: Uint8Array[];
}

export interface TagsModel {
  /** Size-field width of the original Tags element. */
  sizeLength?: number;
  tags: TagNode[];
  /** Non-Tag children of the Tags element, preserved verbatim. */
  others: Uint8Array[];
}

function raw(bytes: Uint8Array, element: BufferElement): Uint8Array {
  return bytes.subarray(element.headerOffset, element.end);
}

function textOf(bytes: Uint8Array, element: BufferElement): string {
  return decodeUtf8(bytes.subarray(element.dataOffset, element.dataEnd)).replace(/\0.*$/s, '');
}

function uintOf(bytes: Uint8Array, element: BufferElement): number {
  let value = 0;
  for (let offset = element.dataOffset; offset < element.dataEnd; offset++) {
    value = value * 256 + bytes[offset];
  }
  return value;
}

function targetLevel(bytes: Uint8Array, target: BufferElement | undefined): number {
  if (!target) {
    return TargetLevel.track;
  }
  const children = childrenOf(bytes, target.dataOffset, target.dataEnd);
  const value = children.find(child => child.id === elementIds.targetTypeValue);
  if (value) {
    return levelByTargetType[uintOf(bytes, value)] ?? TargetLevel.track;
  }
  const type = children.find(child => child.id === elementIds.targetType);
  if (type) {
    return levelByTargetTypeName[textOf(bytes, type).toLowerCase()] ?? TargetLevel.track;
  }
  return TargetLevel.track;
}

function parseSimpleTag(bytes: Uint8Array, element: BufferElement): SimpleTag {
  const children: SimpleChild[] = [];
  let name: string | undefined;
  for (const child of childrenOf(bytes, element.dataOffset, element.dataEnd)) {
    let role: ChildRole = 'other';
    if (child.id === elementIds.tagName) {
      role = 'name';
      name = textOf(bytes, child);
    } else if (child.id === elementIds.tagString || child.id === elementIds.tagBinary) {
      role = 'value';
    } else if (child.id === elementIds.tagLanguage) {
      role = 'language';
    } else if (child.id === elementIds.tagLanguageIETF) {
      role = 'languageIETF';
    } else if (child.id === elementIds.tagDefault) {
      role = 'default';
    }
    children.push({ role, raw: raw(bytes, child), sizeLength: child.sizeLength });
  }
  if (name === undefined) {
    throw new InvalidFileError('Matroska SimpleTag without a TagName');
  }
  return { name, sizeLength: element.sizeLength, children };
}

/** Parse the payload of one Tags element. */
export function parseTags(bytes: Uint8Array, sizeLength?: number): TagsModel {
  const model: TagsModel = { sizeLength, tags: [], others: [] };
  for (const child of childrenOf(bytes, 0)) {
    if (child.id !== elementIds.tag) {
      model.others.push(raw(bytes, child));
      continue;
    }
    const children = childrenOf(bytes, child.dataOffset, child.dataEnd);
    const target = children.find(element => element.id === elementIds.target);
    const simpleTags: SimpleTag[] = [];
    const others: Uint8Array[] = [];
    for (const element of children) {
      if (element.id === elementIds.simpleTag) {
        simpleTags.push(parseSimpleTag(bytes, element));
      } else if (element.id !== elementIds.target) {
        others.push(raw(bytes, element));
      }
    }
    model.tags.push({
      level: targetLevel(bytes, target),
      target: target ? raw(bytes, target) : undefined,
      sizeLength: child.sizeLength,
      simpleTags,
      others
    });
  }
  return model;
}

function serializeSimpleTag(tag: SimpleTag): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const child of tag.children) {
    if (child.text === null) {
      continue;
    }
    if (child.text !== undefined) {
      parts.push(elementBytes(elementIds.tagString, encodeUtf8(child.text), child.sizeLength));
    } else if (child.raw) {
      parts.push(child.raw);
    }
  }
  return elementBytes(elementIds.simpleTag, concatBytes(...parts), tag.sizeLength);
}

function serializeTag(tag: TagNode): Uint8Array {
  const parts: Uint8Array[] = [];
  if (tag.target) {
    parts.push(tag.target);
  }
  parts.push(...tag.others);
  for (const simple of tag.simpleTags) {
    parts.push(serializeSimpleTag(simple));
  }
  return elementBytes(elementIds.tag, concatBytes(...parts), tag.sizeLength);
}

/** Serialize this Tags element payload, without the Tags element header. */
export function serializeTagsPayload(model: TagsModel): Uint8Array {
  const parts: Uint8Array[] = [...model.others];
  for (const tag of model.tags) {
    parts.push(serializeTag(tag));
  }
  return concatBytes(...parts);
}

/** Serialize a complete Tags element, reusing the original element's size-field width. */
export function serializeTagsElement(model: TagsModel): Uint8Array {
  return elementBytes(elementIds.tags, serializeTagsPayload(model), model.sizeLength);
}

interface TargetSpec {
  level: number;
  name: string;
}

interface FieldSpec {
  /** Existing aliases updated by the patch. */
  targets: readonly TargetSpec[];
  /** Native name used when no alias exists yet. */
  preferred: TargetSpec;
  multiple: boolean;
}

const track = (name: string): TargetSpec => ({ level: TargetLevel.track, name });
const album = (name: string): TargetSpec => ({ level: TargetLevel.album, name });
const edition = (name: string): TargetSpec => ({ level: TargetLevel.edition, name });

/** Mirrors the reader's native-to-common mapping. */
const fieldSpecs: Partial<Record<string, FieldSpec>> = {
  title: { targets: [track('TITLE')], preferred: track('TITLE'), multiple: false },
  artist: { targets: [track('ARTIST')], preferred: track('ARTIST'), multiple: false },
  artistSort: { targets: [track('ARTISTSORT')], preferred: track('ARTISTSORT'), multiple: false },
  albumArtist: { targets: [track('ALBUM_ARTIST'), album('ARTIST')], preferred: track('ALBUM_ARTIST'), multiple: false },
  albumArtistSort: { targets: [album('ARTISTSORT')], preferred: album('ARTISTSORT'), multiple: false },
  album: { targets: [track('ALBUM'), album('TITLE')], preferred: track('ALBUM'), multiple: false },
  date: { targets: [track('DATE')], preferred: track('DATE'), multiple: false },
  originalDate: { targets: [album('DATE_RECORDED')], preferred: album('DATE_RECORDED'), multiple: false },
  releaseDate: { targets: [album('DATE_RELEASED')], preferred: album('DATE_RELEASED'), multiple: false },
  composers: { targets: [track('COMPOSER')], preferred: track('COMPOSER'), multiple: true },
  labels: { targets: [track('PUBLISHER')], preferred: track('PUBLISHER'), multiple: true },
  genres: { targets: [track('GENRE')], preferred: track('GENRE'), multiple: true },
  encodedBy: { targets: [track('ENCODER')], preferred: track('ENCODER'), multiple: false },
  encoderSettings: { targets: [track('ENCODER_OPTIONS')], preferred: track('ENCODER_OPTIONS'), multiple: false },
  mbRecordingId: { targets: [track('MUSICBRAINZ_TRACKID')], preferred: track('MUSICBRAINZ_TRACKID'), multiple: false },
  mbReleaseTrackId: {
    targets: [track('MUSICBRAINZ_RELEASETRACKID')],
    preferred: track('MUSICBRAINZ_RELEASETRACKID'),
    multiple: false
  },
  mbReleaseId: {
    targets: [track('MUSICBRAINZ_ALBUMID')],
    preferred: track('MUSICBRAINZ_ALBUMID'),
    multiple: false
  },
  mbArtistId: {
    targets: [track('MUSICBRAINZ_ARTISTID')],
    preferred: track('MUSICBRAINZ_ARTISTID'),
    multiple: true
  },
  mbAlbumArtistId: {
    targets: [track('MUSICBRAINZ_ALBUMARTISTID')],
    preferred: track('MUSICBRAINZ_ALBUMARTISTID'),
    multiple: true
  },
  mbReleaseGroupId: {
    targets: [track('MUSICBRAINZ_RELEASEGROUPID')],
    preferred: track('MUSICBRAINZ_RELEASEGROUPID'),
    multiple: false
  },
  mbWorkId: { targets: [track('MUSICBRAINZ_WORKID')], preferred: track('MUSICBRAINZ_WORKID'), multiple: false }
};

/** Common patch fields that this writer cannot express as Matroska tags are rejected by `applyCommonPatch`. */

interface Match {
  model: TagsModel;
  simple: SimpleTag;
}

function matches(models: readonly TagsModel[], target: TargetSpec): Match[] {
  const result: Match[] = [];
  const name = target.name.toUpperCase();
  for (const model of models) {
    for (const tag of model.tags) {
      if (tag.level !== target.level) {
        continue;
      }
      for (const simple of tag.simpleTags) {
        if (simple.name.toUpperCase() === name) {
          result.push({ model, simple });
        }
      }
    }
  }
  return result;
}

function valueChild(simple: SimpleTag): SimpleChild {
  const child = simple.children.find(item => item.role === 'value');
  if (!child) {
    throw new InvalidFileError(`Matroska SimpleTag '${simple.name}' has no TagString`);
  }
  return child;
}

function valueText(simple: SimpleTag): string {
  const child = valueChild(simple);
  if (child.text !== undefined) {
    return child.text;
  }
  if (child.raw) {
    const element = readBufferElement(child.raw, 0);
    return decodeUtf8(child.raw.subarray(element.dataOffset, element.dataEnd)).replace(/\0.*$/s, '');
  }
  return '';
}

function setValue(simple: SimpleTag, value: string): void {
  const child = valueChild(simple);
  if (child.raw) {
    child.sizeLength = readBufferElement(child.raw, 0).sizeLength;
  }
  child.text = value;
}

function removeSimple(model: TagsModel, simple: SimpleTag): void {
  const index = model.tags.findIndex(tag => tag.simpleTags.includes(simple));
  if (index < 0) {
    throw new InvalidFileError('Matroska tag does not belong to its model');
  }
  model.tags[index].simpleTags.splice(model.tags[index].simpleTags.indexOf(simple), 1);
}

function newSimpleTag(name: string, value: string): SimpleTag {
  return {
    name,
    children: [
      { role: 'name', raw: elementBytes(elementIds.tagName, encodeUtf8(name)) },
      { role: 'value', text: value },
      { role: 'language', raw: elementBytes(elementIds.tagLanguage, encodeUtf8('und')) },
      { role: 'default', raw: elementBytes(elementIds.tagDefault, Uint8Array.of(1)) }
    ]
  };
}

/** A Target element selecting the given level, so a newly created Tag reads back at that level. */
function targetBytes(level: number): Uint8Array {
  return elementBytes(elementIds.target, elementBytes(elementIds.targetTypeValue, uintBytes(level)));
}

/** Insert into the last Tags element, so the written value is the last one the reader maps. */
function insertionTag(models: TagsModel[], target: TargetSpec): TagNode {
  const model = models[models.length - 1];
  for (let index = model.tags.length - 1; index >= 0; index--) {
    if (model.tags[index].level === target.level) {
      return model.tags[index];
    }
  }
  const tag: TagNode = {
    level: target.level,
    // The reader defaults an absent target to track level, so only other levels need one.
    target: target.level === TargetLevel.track ? undefined : targetBytes(target.level),
    simpleTags: [],
    others: []
  };
  model.tags.push(tag);
  return tag;
}

function normalizeText(field: string, value: unknown, multiple: boolean): readonly string[] | null {
  if (value === null) {
    return null;
  }
  if (typeof value === 'string') {
    return [value];
  }
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string')) {
    throw new InvalidPatchError(`Matroska ${field} must be a string, an array of strings, or null`);
  }
  if (!multiple && value.length > 1) {
    throw new InvalidPatchError(`Matroska ${field} accepts a single value`);
  }
  if (value.length === 0) {
    return null;
  }
  return [...value];
}

/**
 * Apply one text field to every existing alias, creating the preferred native
 * name only when no alias exists yet.
 */
function applyTextField(models: TagsModel[], spec: FieldSpec, values: readonly string[] | null): void {
  let found = false;
  for (const target of spec.targets) {
    const targetMatches = matches(models, target);
    if (targetMatches.length === 0) {
      continue;
    }
    found = true;
    if (!spec.multiple) {
      for (const match of targetMatches) {
        if (values === null) {
          removeSimple(match.model, match.simple);
        } else {
          setValue(match.simple, values[0]);
        }
      }
      continue;
    }
    for (let index = 0; index < targetMatches.length; index++) {
      const match = targetMatches[index];
      if (values === null || index >= values.length) {
        removeSimple(match.model, match.simple);
      } else {
        setValue(match.simple, values[index]);
      }
    }
    if (values !== null) {
      for (let index = targetMatches.length; index < values.length; index++) {
        insertionTag(models, target).simpleTags.push(newSimpleTag(target.name, values[index]));
      }
    }
  }
  if (!found && values !== null) {
    const tag = insertionTag(models, spec.preferred);
    for (const value of values) {
      tag.simpleTags.push(newSimpleTag(spec.preferred.name, value));
    }
  }
}

function parsePair(value: string): { no: number | null; of: number | null } {
  const [no, of] = value.split('/', 2);
  const parsedNo = Number.parseInt(no ?? '', 10);
  const parsedOf = Number.parseInt(of ?? '', 10);
  return {
    no: Number.isNaN(parsedNo) ? null : parsedNo,
    of: Number.isNaN(parsedOf) ? null : parsedOf
  };
}

function encodePair(no: number | null, of: number | null): string | null {
  if (no === null && of === null) {
    return null;
  }
  if (no === null) {
    return `/${of}`;
  }
  return of === null ? String(no) : `${no}/${of}`;
}

/**
 * Apply a `n/m` number patch. A partial patch merges with the existing
 * value, because Matroska stores the number and its total together.
 */
function applyPairField(
  models: TagsModel[],
  target: TargetSpec,
  pair: { no?: number | null; of?: number | null } | null
): void {
  const targetMatches = matches(models, target);
  if (pair === null) {
    for (const match of targetMatches) {
      removeSimple(match.model, match.simple);
    }
    return;
  }
  let existing: { no: number | null; of: number | null } = { no: null, of: null };
  for (const match of targetMatches) {
    // The reader lets the last tag win.
    existing = parsePair(valueText(match.simple));
  }
  const text = encodePair(pair.no === undefined ? existing.no : pair.no, pair.of === undefined ? existing.of : pair.of);
  if (text === null) {
    for (const match of targetMatches) {
      removeSimple(match.model, match.simple);
    }
    return;
  }
  if (targetMatches.length === 0) {
    insertionTag(models, target).simpleTags.push(newSimpleTag(target.name, text));
    return;
  }
  for (const match of targetMatches) {
    setValue(match.simple, text);
  }
}

/** Apply the common portion of a prepared patch. Returns whether the tag model changed. */
export function applyCommonPatch(models: TagsModel[], patch: InternalPatch): boolean {
  const before = fingerprint(models);
  for (const [field, value] of Object.entries(patch)) {
    if (value === undefined) {
      continue;
    }
    // normalizeCommonPatch folds trackNumber/trackTotal and discNumber/discTotal into the pairs.
    if (['track', 'disk', 'native', 'trackNumber', 'trackTotal', 'discNumber', 'discTotal'].includes(field)) {
      continue;
    }
    const spec = fieldSpecs[field];
    if (!spec) {
      // A field this container cannot store may still be cleared without effect.
      if (value === null) {
        continue;
      }
      throw new UnsupportedFeatureError(`Matroska does not support common field: ${field}; use native`);
    }
    applyTextField(models, spec, normalizeText(field, value, spec.multiple));
  }
  if (patch.track !== undefined) {
    // The reader derives trackTotal from `2/10` in PART_NUMBER.
    applyPairField(models, track('PART_NUMBER'), normalizeNumberPair(patch.track, 'track') ?? null);
  }
  if (patch.disk !== undefined) {
    // The reader maps track:DISC to the disc number and edition:TOTAL_PARTS to the total.
    const pair = normalizeNumberPair(patch.disk, 'disk') ?? {};
    if (patch.disk === null) {
      applyPairField(models, track('DISC'), null);
      setSingleNumber(models, edition('TOTAL_PARTS'), null);
    } else {
      if (pair.no !== undefined) {
        applyPairField(models, track('DISC'), { no: pair.no });
      }
      if (pair.of !== undefined) {
        setSingleNumber(models, edition('TOTAL_PARTS'), pair.of);
      }
    }
  }
  return before !== fingerprint(models);
}

/** Set a SimpleTag holding one integer, or remove it when `value` is null. */
function setSingleNumber(models: TagsModel[], target: TargetSpec, value: number | null): void {
  const targetMatches = matches(models, target);
  if (value === null) {
    for (const match of targetMatches) {
      removeSimple(match.model, match.simple);
    }
    return;
  }
  if (targetMatches.length === 0) {
    insertionTag(models, target).simpleTags.push(newSimpleTag(target.name, String(value)));
    return;
  }
  for (const match of targetMatches) {
    setValue(match.simple, String(value));
  }
}

/** Apply native fields keyed like `track:TITLE` or `album:TITLE`. */
export function applyNativePatch(models: TagsModel[], native: Readonly<Record<string, unknown>>): boolean {
  const before = fingerprint(models);
  for (const [key, value] of Object.entries(native)) {
    const separator = key.indexOf(':');
    if (separator < 0) {
      throw new UnsupportedFeatureError(`Matroska native field must include a target prefix: ${key}`);
    }
    const prefix = key.slice(0, separator).toLowerCase();
    const name = key.slice(separator + 1);
    if (prefix === 'segment') {
      // `segment:title` is stored in the Segment Info element.
      continue;
    }
    const level = levelByTargetTypeName[prefix];
    if (level === undefined) {
      throw new UnsupportedFeatureError(`Matroska native target is not writable: ${key}`);
    }
    const values = normalizeText(key, value, true);
    const target = { level, name };
    if (values === null) {
      for (const match of matches(models, target)) {
        removeSimple(match.model, match.simple);
      }
      continue;
    }
    const targetMatches = matches(models, target);
    for (let index = 0; index < values.length; index++) {
      if (index < targetMatches.length) {
        setValue(targetMatches[index].simple, values[index]);
      } else {
        insertionTag(models, target).simpleTags.push(newSimpleTag(name, values[index]));
      }
    }
    for (let index = values.length; index < targetMatches.length; index++) {
      removeSimple(targetMatches[index].model, targetMatches[index].simple);
    }
  }
  return before !== fingerprint(models);
}

/** A semantic snapshot, used only to detect whether a patch actually changed the tags. */
function fingerprint(models: readonly TagsModel[]): string {
  return models
    .map(model =>
      model.tags
        .map(tag => `${tag.level}:${tag.simpleTags.map(simple => `${simple.name}=${valueText(simple)}`).join('|')}`)
        .join('/')
    )
    .join('//');
}
