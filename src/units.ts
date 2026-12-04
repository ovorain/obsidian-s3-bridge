import { sha256Hex, utf8 } from './crypto';
import { createRevision, type BlobRef } from './protocol';

export const RECOVERY_ROOT = 's3-bridge-recovery';
export type FileManifest = Readonly<Record<string, BlobRef>>;
export type FileBytes = ReadonlyMap<string, Uint8Array>;

export function manifestFromBytes(files: FileBytes): FileManifest {
  return Object.fromEntries([...files].map(([path, bytes]) => [path, { hash: sha256Hex(bytes), size: bytes.length }]));
}

export function hashUnit(files: FileManifest | null): string | null {
  if (files === null) return null;
  const entries = Object.keys(files).sort().map((path) => [path, files[path].hash, files[path].size]);
  return sha256Hex(utf8(JSON.stringify(entries)));
}

export function isRecoveryPath(path: string): boolean {
  return path.split('/')[0].normalize('NFC').toLowerCase() === RECOVERY_ROOT;
}

export function recoveryPath(unit: string, hash: string): string {
  return `${RECOVERY_ROOT}/conflicts/${sha256Hex(utf8(unit))}/${hash}`;
}

export function validateUnitManifest(unit: string, files: FileManifest | null): void {
  // Apply the same membership and portable path rules to both sides of sync.
  createRevision({ format: 1, unit, files, parents: [], device: 'scan', time: '2000-01-01T00:00:00Z' });
}

export function findPathCollisions(groups: Iterable<{ unit: string; paths: Iterable<string> }>): Set<string> {
  const locations = new Map<string, Map<string, Set<string>>>();
  for (const { unit, paths } of groups) {
    for (const path of paths) {
      const segments = path.split('/');
      let partial = '';
      for (const [index, segment] of segments.entries()) {
        partial += (index === 0 ? '' : '/') + segment;
        const key = partial.normalize('NFC').toLowerCase().normalize('NFC');
        const variant = `${index === segments.length - 1 ? 'file' : 'dir'}:${partial}`;
        let variants = locations.get(key);
        if (!variants) locations.set(key, variants = new Map());
        let units = variants.get(variant);
        if (!units) variants.set(variant, units = new Set());
        units.add(unit);
      }
    }
  }
  const collided = new Set<string>();
  for (const variants of locations.values()) {
    if (variants.size < 2) continue;
    const owners = new Set([...variants.values()].flatMap((units) => [...units]));
    if (owners.size > 1) for (const owner of owners) collided.add(owner);
  }
  return collided;
}
