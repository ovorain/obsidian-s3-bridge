import { isSha256Id, validateRevision, type Revision } from './protocol';
import { validateUnitManifest } from './units';

export interface UnitBaseline {
  hash: string | null;
  heads: string[];
  protectAbsence?: true;
}

export interface SyncState {
  format: 1;
  remoteIdentity: string;
  scopeIdentity: string;
  deviceId: string;
  baselines: Record<string, UnitBaseline>;
  published: Record<string, UnitBaseline>;
  knownHeads: string[];
  pendingPublish?: Revision;
  pendingApply?: { operationId: string; unit: string; after: UnitBaseline };
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid saved sync state');
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Error('Invalid saved sync state');
  return value as Record<string, unknown>;
}

function string(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || /[\p{Cc}\p{Cs}]/u.test(value)) throw new Error('Invalid saved sync state identity');
  return value;
}

function hash(value: unknown): string | null {
  if (value !== null && !isSha256Id(value)) throw new Error('Invalid saved unit hash');
  return value;
}

function hashes(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every(isSha256Id) || new Set(value).size !== value.length) {
    throw new Error('Invalid saved revision IDs');
  }
  return [...value].sort();
}

function baseline(value: unknown): UnitBaseline {
  const row = object(value);
  if (row.protectAbsence !== undefined && row.protectAbsence !== true) throw new Error('Invalid saved deletion protection');
  return { hash: hash(row.hash), heads: hashes(row.heads), ...(row.protectAbsence && { protectAbsence: true }) };
}

function unitBaselines(value: unknown): Record<string, UnitBaseline> {
  return Object.fromEntries(Object.entries(object(value)).map(([unit, value]) => {
    validateUnitManifest(unit, null);
    return [unit, baseline(value)];
  }));
}

export function parseSyncState(value: unknown): SyncState {
  const state = object(value);
  if (state.format !== 1) throw new Error('Unsupported saved sync state');
  const result: SyncState = {
    format: 1,
    remoteIdentity: string(state.remoteIdentity),
    scopeIdentity: string(state.scopeIdentity),
    deviceId: string(state.deviceId),
    baselines: unitBaselines(state.baselines),
    published: unitBaselines(state.published),
    knownHeads: hashes(state.knownHeads),
  };
  if (Object.values(result.published).some((basis) => basis.heads.length !== 1)) throw new Error('Invalid saved publication progress');
  if (state.pendingPublish !== undefined) {
    const pending = validateRevision(state.pendingPublish);
    if (pending.device !== result.deviceId) throw new Error('Invalid saved publication device');
    result.pendingPublish = pending;
  }
  if (state.pendingApply !== undefined) {
    const pending = object(state.pendingApply);
    const unit = string(pending.unit);
    validateUnitManifest(unit, null);
    // An older prerelease intent has no receipt. Retain the prior baseline.
    if (pending.operationId !== undefined) {
      if (!isSha256Id(pending.operationId)) throw new Error('Invalid saved apply operation ID');
      result.pendingApply = { operationId: pending.operationId, unit, after: baseline(pending.after) };
    }
  }
  if (result.pendingPublish && result.pendingApply) throw new Error('Invalid overlapping sync operations in saved state');
  return result;
}

export function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}
