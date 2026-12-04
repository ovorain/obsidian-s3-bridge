import { sha256Hex, utf8 } from '../src/crypto';
import type { LocalApply, LocalPort, LocalUnit, SyncEngineOptions, SyncScope, SyncState } from '../src/engine';
import { SyncEngine } from '../src/engine';
import { decodeRevision, REVISIONS_PREFIX } from '../src/protocol';
import type { ObjectStore } from '../src/s3';
import { hashUnit, manifestFromBytes } from '../src/units';

export const fixedTime = '2026-12-04T00:00:00.000Z';
const text = new TextDecoder();

export class MemoryStore implements ObjectStore {
  readonly objects = new Map<string, Uint8Array>();
  readonly puts: string[] = [];
  putHook?: (key: string, bytes: Uint8Array) => void;
  getHook?: (key: string) => void;

  async list(prefix: string): Promise<string[]> {
    return [...this.objects.keys()].filter((key) => key.startsWith(prefix)).reverse();
  }
  async get(key: string): Promise<Uint8Array | null> {
    this.getHook?.(key);
    return this.objects.get(key)?.slice() ?? null;
  }
  async put(key: string, bytes: Uint8Array): Promise<void> {
    this.puts.push(key);
    this.putHook?.(key, bytes);
    this.objects.set(key, bytes.slice());
  }
  revisions() {
    return [...this.objects.entries()].filter(([key]) => key.startsWith(REVISIONS_PREFIX))
      .map(([, bytes]) => decodeRevision(bytes));
  }
}

export const fileUnit = (path: string): string => `file:${path}`;

export class MemoryLocal implements LocalPort {
  readonly units = new Map<string, Map<string, Uint8Array>>();
  readonly recovery = new Map<string, Uint8Array>();
  readonly skipped = new Map<string, string>();
  beforeRead?: (path: string) => void;
  beforeApply?: (change: LocalApply) => void;
  applyCount = 0;
  private receipt?: string;

  set(path: string, bytes: string | Uint8Array): void {
    this.setUnit(fileUnit(path), { [path]: bytes });
  }
  setUnit(unit: string, files: Record<string, string | Uint8Array>): void {
    this.units.set(unit, new Map(Object.entries(files).map(([path, value]) =>
      [path, typeof value === 'string' ? utf8(value) : value.slice()])));
  }
  delete(path: string): void { this.units.delete(fileUnit(path)); }
  text(path: string): string | undefined {
    const value = this.units.get(fileUnit(path))?.get(path);
    return value && text.decode(value);
  }
  texts(): string[] {
    return [...this.units.values()].flatMap((files) => [...files.values()])
      .concat([...this.recovery.values()]).map((value) => text.decode(value));
  }
  async scan(): Promise<readonly LocalUnit[]> {
    return [...new Set([...this.units.keys(), ...this.skipped.keys()])].map((unit) => {
      const skipped = this.skipped.get(unit);
      const files = this.units.get(unit);
      return skipped ? { unit, skipped, paths: [...files?.keys() ?? []] } : { unit, files: manifestFromBytes(files!) };
    });
  }
  async read(path: string): Promise<Uint8Array> {
    this.beforeRead?.(path);
    for (const files of this.units.values()) {
      const bytes = files.get(path);
      if (bytes) return bytes.slice();
    }
    throw new Error('Missing local file in test');
  }
  async isApplied(operationId: string): Promise<boolean> { return this.receipt === operationId; }
  async apply(change: LocalApply): Promise<boolean> {
    this.applyCount++;
    this.beforeApply?.(change);
    const current = this.units.get(change.unit);
    if (hashUnit(current ? manifestFromBytes(current) : null) !== change.expectedHash) return false;
    if (change.files === null) this.units.delete(change.unit);
    else this.units.set(change.unit, new Map(change.files));
    for (const copy of change.recoveries) {
      for (const [path, bytes] of copy.files) this.recovery.set(path, bytes.slice());
    }
    this.receipt = change.operationId;
    return true;
  }
}

export class Device {
  readonly local = new MemoryLocal();
  state: SyncState | null = null;
  saveCount = 0;
  newIdentities = 0;
  saveHook?: (state: SyncState) => void;
  scope: SyncScope = { identity: 'default', includes: () => true };
  remoteIdentity = 'remote A';
  clock = fixedTime;

  constructor(readonly name: string, readonly store: MemoryStore) {}

  engine(overrides: Partial<SyncEngineOptions> = {}): SyncEngine {
    return new SyncEngine({
      store: this.store,
      local: this.local,
      remoteIdentity: this.remoteIdentity,
      scope: this.scope,
      loadState: async () => structuredClone(this.state),
      saveState: async (state) => {
        this.saveCount++;
        this.saveHook?.(state);
        this.state = structuredClone(state);
      },
      createDeviceId: () => `${this.name}-${++this.newIdentities}`,
      now: () => new Date(this.clock),
      ...overrides,
    });
  }
  sync() { return this.engine().sync(); }
}

export function reference(bytes: string) {
  const encoded = utf8(bytes);
  return { hash: sha256Hex(encoded), size: encoded.length };
}
