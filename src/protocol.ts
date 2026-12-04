import { sha256Hex, utf8 } from './crypto';
import { CONFIG_PREFIX, validateLogicalPath, validatePluginId } from './paths';

export const BLOBS_PREFIX = 'v1/blobs/';
export const REVISIONS_PREFIX = 'v1/revisions/';
export const PLUGINS_PREFIX = `${CONFIG_PREFIX}plugins/`;

export interface BlobRef { hash: string; size: number }

export interface RevisionPayload {
  format: 1;
  unit: string;
  parents: string[];
  device: string;
  time: string;
  files: Record<string, BlobRef> | null;
}

export interface Revision extends RevisionPayload { id: string }

const sha256Id = /^[a-f0-9]{64}$/;
const wirePayloadFields = ['format', 'unit', 'parents', 'device', 'time', 'files'];
const textDecoder = new TextDecoder('utf-8', { fatal: true });

export function isSha256Id(value: unknown): value is string {
  return typeof value === 'string' && sha256Id.test(value);
}

export function blobKey(hash: string): string {
  if (!isSha256Id(hash)) throw new Error('Invalid blob hash');
  return `${BLOBS_PREFIX}${hash}`;
}

export function revisionKey(id: string): string {
  if (!isSha256Id(id)) throw new Error('Invalid revision ID');
  return `${REVISIONS_PREFIX}${id}.json`;
}

function asRecord(value: unknown, message: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) throw new Error(message);
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Error(message);
  return value as Record<string, unknown>;
}

function exactFields(value: Record<string, unknown>, fields: readonly string[], message: string): void {
  if (Object.keys(value).length !== fields.length || fields.some((field) => !Object.prototype.hasOwnProperty.call(value, field))) {
    throw new Error(message);
  }
}

function validateUnit(unit: unknown): { path: string; kind: 'file' | 'plugin' } {
  if (typeof unit === 'string' && unit.startsWith('file:')) {
    const path = validateLogicalPath(unit.slice('file:'.length));
    if (path.toLowerCase().startsWith(PLUGINS_PREFIX)) {
      const parts = path.slice(PLUGINS_PREFIX.length).split('/');
      // Only the root data.json of each plugin has a separate file revision.
      if (!path.startsWith(PLUGINS_PREFIX) || parts.length !== 2 || parts[1] !== 'data.json') {
        throw new Error('Invalid file unit: plugin installation paths belong to a plugin unit');
      }
      validatePluginId(parts[0]);
    } else if (path.toLowerCase() === `${CONFIG_PREFIX}plugins`) {
      throw new Error('Invalid file unit: the configuration plugins directory is reserved');
    }
    return { path, kind: 'file' };
  }
  if (typeof unit === 'string' && unit.startsWith('plugin:')) {
    const id = validatePluginId(unit.slice('plugin:'.length));
    return { path: `${PLUGINS_PREFIX}${id}/`, kind: 'plugin' };
  }
  throw new Error('Invalid revision unit');
}

// A case-insensitive or Unicode-normalizing filesystem must not merge distinct
// names, even when the conflict affects only a directory or a directory/file pair.
function checkPathCollision(path: string, paths: Map<string, { path: string; type: 'file' | 'directory' }>): void {
  const segments = path.split('/');
  let partial = '';
  for (let index = 0; index < segments.length; index++) {
    partial += (index === 0 ? '' : '/') + segments[index];
    const type = index === segments.length - 1 ? 'file' : 'directory';
    const key = partial.normalize('NFC').toLowerCase().normalize('NFC');
    const previous = paths.get(key);
    if (previous && (previous.path !== partial || previous.type !== type)) {
      throw new Error('Revision contains paths that collide on a case-insensitive or Unicode-normalizing filesystem');
    }
    paths.set(key, { path: partial, type });
  }
}

function isUtcTimestamp(value: string): boolean {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?Z$/.exec(value);
  if (!match) return false;
  const canonical = `${match[1]}.${(match[2] ?? '').slice(0, 3).padEnd(3, '0')}Z`;
  const date = new Date(canonical);
  return Number.isFinite(date.valueOf()) && date.toISOString() === canonical;
}

function normalizePayload(value: Record<string, unknown>): RevisionPayload {
  const { format, unit, parents, device, time, files } = value;
  if (format !== 1) throw new Error('Unsupported revision format');
  if (typeof unit !== 'string') throw new Error('Invalid revision unit');
  const membership = validateUnit(unit);
  if (!Array.isArray(parents)) throw new Error('Invalid revision parent IDs');
  const uniqueParents = new Set<string>();
  for (const parent of parents) {
    if (!isSha256Id(parent) || uniqueParents.has(parent)) throw new Error('Invalid or duplicate revision parent ID');
    uniqueParents.add(parent);
  }
  if (typeof device !== 'string' || !device.trim() || /[\p{Cc}\p{Cs}]/u.test(device)) {
    throw new Error('Invalid revision device identifier');
  }
  if (typeof time !== 'string' || !isUtcTimestamp(time)) {
    throw new Error('Invalid revision timestamp: expected a UTC ISO timestamp such as 2026-12-04T08:00:00.000Z');
  }
  let normalizedFiles: Record<string, BlobRef> | null = null;
  if (files !== null) {
    const fileMap = asRecord(files, 'Invalid revision file map');
    const entries = Object.keys(fileMap);
    if (entries.length === 0 || (membership.kind === 'file' && entries.length !== 1)) {
      throw new Error('Invalid revision file map for unit');
    }
    normalizedFiles = Object.create(null) as Record<string, BlobRef>;
    const paths = new Map<string, { path: string; type: 'file' | 'directory' }>();
    for (const path of entries) {
      validateLogicalPath(path);
      const belongs = membership.kind === 'file'
        ? path === membership.path
        : path.startsWith(membership.path) && path.slice(membership.path.length).split('/')[0].toLowerCase() !== 'data.json';
      if (!belongs) throw new Error('Revision file does not belong to the declared unit');
      checkPathCollision(path, paths);
      const reference = asRecord(fileMap[path], 'Invalid revision blob reference');
      exactFields(reference, ['hash', 'size'], 'Invalid revision blob reference');
      const { hash, size } = reference;
      if (!isSha256Id(hash) || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
        throw new Error('Invalid revision blob hash or size');
      }
      normalizedFiles[path] = { hash, size };
    }
  }
  return { format, unit, parents: [...uniqueParents].sort(), device, time, files: normalizedFiles };
}

// Write keys ourselves so JSON.stringify's special numeric-key ordering cannot
// affect lexicographic wire order (for example, the filename "100").
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    const entries = Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

export function createRevision(payload: RevisionPayload): Revision {
  const input = asRecord(payload, 'Invalid revision payload');
  exactFields(input, wirePayloadFields, 'Invalid revision payload fields');
  const normalized = normalizePayload(input);
  return { ...normalized, id: sha256Hex(utf8(canonicalJson(normalized))) };
}

export function validateRevision(value: unknown, expectedId?: string): Revision {
  const input = asRecord(value, 'Invalid revision object');
  exactFields(input, [...wirePayloadFields, 'id'], 'Invalid revision fields');
  const { id } = input;
  if (!isSha256Id(id) || (expectedId !== undefined && expectedId !== id)) {
    throw new Error('Invalid revision ID or ID does not match the requested object');
  }
  const normalized = normalizePayload(input);
  if (normalized.parents.includes(id)) throw new Error('Revision cannot reference itself as a parent');
  if (sha256Hex(utf8(canonicalJson(normalized))) !== id) throw new Error('Revision ID does not match its contents');
  return { ...normalized, id };
}

export function encodeRevision(revision: Revision): Uint8Array<ArrayBuffer> {
  return utf8(canonicalJson(validateRevision(revision)));
}

export function decodeRevision(bytes: Uint8Array, expectedId?: string): Revision {
  let text: string;
  try {
    text = textDecoder.decode(bytes);
  } catch {
    throw new Error('Invalid revision UTF-8');
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('Invalid revision JSON');
  }
  return validateRevision(value, expectedId);
}
