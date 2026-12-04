import { hex, sha256Hex } from './crypto';
import { blobKey, createRevision, decodeRevision, encodeRevision, PLUGINS_PREFIX, revisionKey, type Revision } from './protocol';
import { RevisionGraph } from './revisions';
import type { ObjectStore } from './s3';
import { parseSyncState, sameIds, type SyncState, type UnitBaseline } from './state';
import { findPathCollisions, hashUnit, isRecoveryPath, recoveryPath, validateUnitManifest, type FileBytes, type FileManifest } from './units';

export { parseSyncState } from './state';
export type { SyncState } from './state';
export type { FileManifest, FileBytes } from './units';

export type LocalUnit = { unit: string; files: FileManifest } | { unit: string; skipped: string; paths?: readonly string[] };
export interface LocalPort {
  scan(signal?: AbortSignal): Promise<readonly LocalUnit[]>;
  read(path: string, signal?: AbortSignal): Promise<Uint8Array>;
  apply(change: LocalApply, signal?: AbortSignal): Promise<boolean>;
  isApplied(operationId: string, signal?: AbortSignal): Promise<boolean>;
}
export interface LocalApply {
  operationId: string;
  unit: string;
  expectedHash: string | null;
  files: FileBytes | null;
  recoveries: readonly ConflictCopy[];
}
export interface ConflictCopy {
  revisionId: string;
  device: string;
  path: string;
  files: FileBytes;
}
export interface SyncScope {
  identity: string;
  includes(unit: string, files: FileManifest | null): boolean;
  maxFileBytes?: number;
}
export interface SyncEngineOptions {
  store: ObjectStore;
  local: LocalPort;
  remoteIdentity: string;
  scope: SyncScope;
  loadState(): Promise<SyncState | null>;
  saveState(state: SyncState): Promise<void>;
  createDeviceId(): string;
  now?: () => Date;
}
export interface SyncRunOptions { signal?: AbortSignal }
export interface ConflictVersion {
  revisionId: string;
  device: string;
  path?: string;
}
export type SyncChange =
  | { kind: 'upload' | 'download'; unit: string; paths: string[] }
  | { kind: 'delete'; unit: string; direction: 'local' | 'remote'; paths: string[] }
  | { kind: 'conflict'; unit: string; paths: string[]; versions: ConflictVersion[]; includesDeletion: boolean }
  | { kind: 'skipped'; unit: string; paths: string[]; reason: string };
export interface SyncReport {
  preview: boolean;
  upload: number;
  download: number;
  delete: number;
  conflict: number;
  skipped: number;
  changes: SyncChange[];
}

type Scan = Map<string, LocalUnit>;
type Baselines = Record<string, UnitBaseline>;

function protectUnitAbsence(state: SyncState, unit: string): SyncState {
  const layer = state.published[unit] ? 'published' : 'baselines';
  const basis = state[layer][unit];
  if (!basis || basis.protectAbsence) return state;
  return { ...state, [layer]: { ...state[layer], [unit]: { ...basis, protectAbsence: true } } };
}

function protectBaselines(baselines: Baselines): Baselines {
  return Object.fromEntries(Object.entries(baselines).map(([unit, basis]) => [unit, { ...basis, protectAbsence: true }]));
}
interface Candidate { hash: string; revision: Revision; files: FileManifest }

function candidates(heads: readonly Revision[]): Candidate[] {
  const distinct = new Map<string, Candidate>();
  // Content hashes choose the primary. Sorting by ID only labels equal content.
  for (const revision of [...heads].sort((left, right) => left.id < right.id ? -1 : left.id === right.id ? 0 : 1)) {
    if (!revision.files) continue;
    const hash = hashUnit(revision.files)!;
    if (!distinct.has(hash)) distinct.set(hash, { hash, revision, files: revision.files });
  }
  return [...distinct.keys()].sort().map((hash) => distinct.get(hash)!);
}

function unitPaths(unit: string, files: FileManifest | null): string[] {
  if (files) return Object.keys(files).sort();
  return [unit.startsWith('file:') ? unit.slice(5) : `${PLUGINS_PREFIX}${unit.slice(7)}`];
}

function cancellationCheck(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('Sync cancelled');
}

export class SyncEngine {
  private running = false;
  constructor(private readonly options: SyncEngineOptions) {}

  sync(options?: SyncRunOptions): Promise<SyncReport> { return this.run(false, options); }
  preview(options?: SyncRunOptions): Promise<SyncReport> { return this.run(true, options); }

  private async run(preview: boolean, options?: SyncRunOptions): Promise<SyncReport> {
    if (this.running) throw new Error('Sync is already running');
    this.running = true;
    try {
      return await new SyncRun(this.options, preview, options?.signal).run();
    } finally {
      this.running = false;
    }
  }
}

class SyncRun {
  private state!: SyncState;
  private graph!: RevisionGraph;
  private readonly report: SyncReport;

  constructor(private readonly options: SyncEngineOptions, preview: boolean, private readonly signal?: AbortSignal) {
    this.report = { preview, upload: 0, download: 0, delete: 0, conflict: 0, skipped: 0, changes: [] };
  }

  async run(): Promise<SyncReport> {
    this.check();
    const saved = await this.options.loadState();
    const validated = saved === null ? null : parseSyncState(saved);
    const current = validated?.remoteIdentity === this.options.remoteIdentity ? validated : null;
    this.graph = await RevisionGraph.load(this.options.store, () => this.check());
    if (current) this.checkKnownRevisions(current);
    const scan = await this.scan();
    const scopeChanged = current?.scopeIdentity !== this.options.scope.identity;
    this.state = current ?? parseSyncState({
      format: 1, remoteIdentity: this.options.remoteIdentity, scopeIdentity: this.options.scope.identity,
      deviceId: this.report.preview ? 'preview' : this.options.createDeviceId(), baselines: {}, published: {}, knownHeads: [],
    });
    const collisions = this.collisions(scan);
    const knownHeads = this.graph.knownHeads();
    if (!current || scopeChanged || !sameIds(knownHeads, this.state.knownHeads)) {
      await this.persist({
        ...this.state, knownHeads, scopeIdentity: this.options.scope.identity,
        baselines: scopeChanged ? protectBaselines(this.state.baselines) : this.state.baselines,
        published: scopeChanged ? protectBaselines(this.state.published) : this.state.published,
        ...(scopeChanged && this.state.pendingApply && {
          pendingApply: { ...this.state.pendingApply, after: { ...this.state.pendingApply.after, protectAbsence: true } },
        }),
      });
    }
    if (this.state.pendingPublish) await this.resumePublication(this.state.pendingPublish, scan, collisions);
    const deferredUnit = this.state.pendingApply ? await this.resumeApply(scan, collisions) : undefined;
    const units = new Set([...scan.keys(), ...this.graph.units(), ...Object.keys(this.state.baselines)]);
    for (const unit of [...units].sort()) {
      this.check();
      if (unit !== deferredUnit) await this.reconcile(unit, scan.get(unit), collisions.has(unit));
    }
    this.check();
    return this.report;
  }

  private check(): void { cancellationCheck(this.signal); }

  private async persist(state: SyncState): Promise<void> {
    this.check();
    if (!this.report.preview) await this.options.saveState(state);
    this.state = state;
  }

  private checkKnownRevisions(state: SyncState): void {
    for (const id of state.knownHeads) this.graph.require(id);
    for (const [unit, baseline] of Object.entries(state.baselines)) {
      for (const id of baseline.heads) this.graph.require(id, unit);
    }
    for (const [unit, basis] of Object.entries(state.published)) {
      const revision = this.graph.require(basis.heads[0], unit);
      if (revision.device !== state.deviceId || basis.hash !== hashUnit(revision.files)) throw new Error('Invalid saved publication progress');
    }
    if (state.pendingPublish) for (const id of state.pendingPublish.parents) this.graph.require(id, state.pendingPublish.unit);
    if (state.pendingApply) for (const id of state.pendingApply.after.heads) this.graph.require(id, state.pendingApply.unit);
  }

  private async scan(): Promise<Scan> {
    this.check();
    const scan = new Map<string, LocalUnit>();
    for (const entry of await this.options.local.scan(this.signal)) {
      const { unit } = entry;
      if (scan.has(unit)) throw new Error('Vault scan returned a duplicate unit');
      validateUnitManifest(unit, 'files' in entry ? entry.files : null);
      scan.set(unit, entry);
    }
    this.check();
    return scan;
  }

  private allowed(unit: string, files: FileManifest | null): boolean {
    return !unitPaths(unit, files).some(isRecoveryPath) && this.options.scope.includes(unit, files);
  }

  private tooLarge(files: FileManifest | null): boolean {
    return files !== null && this.options.scope.maxFileBytes !== undefined &&
      Object.values(files).some(({ size }) => size > this.options.scope.maxFileBytes!);
  }

  private inScope(unit: string, files: FileManifest | null, heads: readonly Revision[]): boolean {
    return this.allowed(unit, null) && this.allowed(unit, files) && heads.every((head) => this.allowed(unit, head.files));
  }

  private withinSizeLimit(files: FileManifest | null, heads: readonly Revision[]): boolean {
    return !this.tooLarge(files) && heads.every((head) => !this.tooLarge(head.files));
  }

  private collisions(scan: Scan): Set<string> {
    const groups = [];
    for (const [unit, entry] of scan) {
      const paths = 'files' in entry ? Object.keys(entry.files) : entry.paths ?? [];
      groups.push({ unit, paths: paths.filter((path) => !isRecoveryPath(path)) });
    }
    for (const unit of this.graph.units()) {
      if (!this.allowed(unit, null)) continue;
      for (const head of this.graph.heads(unit)) {
        if (head.files && this.allowed(unit, head.files) && !this.tooLarge(head.files)) {
          groups.push({ unit, paths: Object.keys(head.files) });
        }
      }
    }
    const pending = this.state.pendingPublish;
    if (pending?.files && this.allowed(pending.unit, pending.files) && !this.tooLarge(pending.files)) {
      groups.push({ unit: pending.unit, paths: Object.keys(pending.files) });
    }
    return findPathCollisions(groups);
  }

  private add(change: SyncChange): void {
    this.report[change.kind]++;
    this.report.changes.push(change);
  }

  private async protectAbsence(unit: string): Promise<void> {
    const protectedState = protectUnitAbsence(this.state, unit);
    if (protectedState !== this.state) await this.persist(protectedState);
  }

  private async skip(unit: string, paths: string[], reason: string, protect = true): Promise<void> {
    if (protect) await this.protectAbsence(unit);
    this.add({ kind: 'skipped', unit, paths, reason });
  }

  private basis(unit: string): UnitBaseline | undefined {
    return this.state.published[unit] ?? this.state.baselines[unit];
  }

  private async setBaseline(unit: string, baseline: UnitBaseline, clearApply = false): Promise<void> {
    const old = this.state.baselines[unit];
    const { [unit]: published, ...remaining } = this.state.published;
    if (!clearApply && !published && old && old.hash === baseline.hash && sameIds(old.heads, baseline.heads) &&
      old.protectAbsence === baseline.protectAbsence) return;
    const { pendingApply, ...rest } = this.state;
    await this.persist({
      ...rest, published: remaining, baselines: { ...rest.baselines, [unit]: baseline },
      ...(!clearApply && pendingApply && { pendingApply }),
    });
  }

  private async resumePublication(revision: Revision, scan: Scan, collisions: ReadonlySet<string>): Promise<void> {
    const { unit, files } = revision;
    const key = revisionKey(revision.id);
    this.check();
    const existing = this.graph.has(revision.id) ? revision : await this.options.store.get(key);
    if (existing instanceof Uint8Array) decodeRevision(existing, revision.id);
    if (existing === null) {
      const heads = files === null ? this.graph.heads(unit) : [];
      const basis = this.basis(unit);
      const staleDeletion = files === null && (scan.has(unit) || !basis || basis.protectAbsence);
      if (staleDeletion || collisions.has(unit) || !this.inScope(unit, files, heads) || !this.withinSizeLimit(files, heads)) {
        const { pendingPublish: _, ...rest } = this.state;
        await this.persist(files === null ? protectUnitAbsence(rest, unit) : rest);
        return;
      }
      // The saved intent follows verified blob uploads. Recheck availability
      // across restarts before creating a revision that points to lost objects.
      if (revision.files) await this.download(revision.files);
      if (!this.report.preview) await this.put(key, encodeRevision(revision));
      this.addPublication(revision);
    }
    await this.confirmPublication(revision);
  }

  private async confirmPublication(revision: Revision): Promise<void> {
    this.graph.add(revision);
    const { pendingPublish: _, ...rest } = this.state;
    const prior = this.basis(revision.unit);
    const baseline: UnitBaseline = { hash: hashUnit(revision.files), heads: [revision.id] };
    if (prior?.protectAbsence) baseline.protectAbsence = true;
    await this.persist({
      ...rest, knownHeads: this.graph.knownHeads(),
      published: { ...rest.published, [revision.unit]: baseline },
    });
  }

  private async resumeApply(scan: Scan, collisions: ReadonlySet<string>): Promise<string | undefined> {
    const { pendingApply, ...rest } = this.state;
    const { operationId, unit, after } = pendingApply!;
    this.check();
    if (await this.options.local.isApplied(operationId, this.signal)) {
      await this.setBaseline(unit, after, true);
      return;
    }

    const local = scan.get(unit);
    const files = local && 'files' in local ? local.files : null;
    const plannedHeads = after.heads.map((id) => this.graph.require(id, unit));
    const currentHeads = this.graph.heads(unit);
    // The user may have independently chosen the planned primary. Finish the
    // outstanding copies before that choice supersedes a conflicting revision.
    if (files && hashUnit(files) === after.hash && candidates(plannedHeads).length > 1 &&
      !collisions.has(unit) && this.inScope(unit, files, [...plannedHeads, ...currentHeads]) &&
      this.withinSizeLimit(files, [...plannedHeads, ...currentHeads])) {
      const applied = await this.materialize(unit, files, after.hash, this.basis(unit), plannedHeads, operationId);
      if (!applied) return unit;
    } else {
      await this.persist(rest);
    }
  }

  private async reconcile(unit: string, local: LocalUnit | undefined, collides: boolean): Promise<void> {
    const oldFiles = local && 'files' in local ? local.files : null;
    const paths = local && 'skipped' in local && local.paths ? [...local.paths] : unitPaths(unit, oldFiles);
    let heads = this.graph.heads(unit);
    if (!this.inScope(unit, oldFiles, heads)) {
      await this.protectAbsence(unit);
      return;
    }
    if (local && 'skipped' in local) return this.skip(unit, paths, local.skipped);
    if (collides) return this.skip(unit, paths, 'Portable path collision');
    if (!this.withinSizeLimit(oldFiles, heads)) {
      return this.skip(unit, paths, 'File exceeds the size limit');
    }
    const localHash = hashUnit(oldFiles);
    let baseline = this.basis(unit);
    const changed = baseline ? baseline.hash !== localHash : oldFiles !== null;
    const mayDelete = baseline && !baseline.protectAbsence;
    const sameFirstContent = !baseline && heads.some((head) => head.files && hashUnit(head.files) === localHash);
    if (changed && (oldFiles || mayDelete) && !sameFirstContent) {
      const revision = createRevision({
        format: 1, unit, files: oldFiles, parents: baseline?.heads ?? [],
        device: this.state.deviceId, time: (this.options.now?.() ?? new Date()).toISOString(),
      });
      if (oldFiles) {
        const verified = await this.readLocal(oldFiles);
        if (!verified) return this.skip(unit, paths, 'Local file changed or became unreadable while scanning');
        if (!this.report.preview) await this.upload(verified, oldFiles);
      }
      if (!this.report.preview) {
        await this.persist({ ...this.state, pendingPublish: revision });
        await this.put(revisionKey(revision.id), encodeRevision(revision));
      }
      this.addPublication(revision);
      await this.confirmPublication(revision);
      heads = this.graph.heads(unit);
      baseline = this.basis(unit);
    }
    if (heads.length === 0) return;
    await this.materialize(unit, oldFiles, localHash, baseline, heads);
  }

  private addPublication(revision: Revision): void {
    if (revision.files) this.add({ kind: 'upload', unit: revision.unit, paths: unitPaths(revision.unit, revision.files) });
    else this.add({ kind: 'delete', unit: revision.unit, paths: unitPaths(revision.unit, null), direction: 'remote' });
  }

  private async materialize(unit: string, local: FileManifest | null, localHash: string | null,
    baseline: UnitBaseline | undefined, heads: Revision[], pendingOperationId?: string): Promise<boolean> {
    const live = candidates(heads);
    const primary: Candidate | undefined = live[0];
    const targetHash = primary?.hash ?? null;
    const headIds = heads.map(({ id }) => id).sort();
    const includesDeletion = heads.some(({ files }) => files === null);
    const conflict = live.length > 1 || (live.length > 0 && includesDeletion);
    const reportConflict = conflict && (pendingOperationId !== undefined || !baseline || !sameIds(baseline.heads, headIds));
    const recoveries = reportConflict ? live.slice(1) : [];
    const after = { hash: targetHash, heads: headIds };
    if (localHash !== targetHash || recoveries.length > 0) {
      if (!this.report.preview) {
        const copies: ConflictCopy[] = [];
        const bytes = primary ? await this.download(primary.files) : null;
        for (const { hash, revision, files } of recoveries) {
          const path = recoveryPath(unit, hash);
          const material = await this.download(files);
          copies.push({ path, revisionId: revision.id, device: revision.device,
            files: new Map([...material].map(([relative, content]) => [`${path}/${relative}`, content])) });
        }
        const operationId = pendingOperationId ?? hex(globalThis.crypto.getRandomValues(new Uint8Array(32)));
        if (!pendingOperationId) await this.persist({ ...this.state, pendingApply: { operationId, unit, after } });
        this.check();
        const applied = await this.options.local.apply({ operationId, unit, expectedHash: localHash, files: bytes, recoveries: copies }, this.signal);
        const { pendingApply: _, ...rest } = this.state;
        if (!applied) {
          await this.persist(rest);
          await this.skip(unit, unitPaths(unit, local), 'Local unit changed during sync', false);
          return false;
        }
        await this.setBaseline(unit, after, true);
      } else {
        await this.setBaseline(unit, after, pendingOperationId !== undefined);
      }
      if (localHash !== targetHash) {
        if (primary) this.add({ kind: 'download', unit, paths: unitPaths(unit, primary.files) });
        else this.add({ kind: 'delete', unit, paths: unitPaths(unit, local), direction: 'local' });
      }
    } else {
      await this.setBaseline(unit, after, pendingOperationId !== undefined);
    }
    if (reportConflict) {
      this.add({ kind: 'conflict', unit, paths: unitPaths(unit, primary?.files ?? null), includesDeletion,
        versions: live.map(({ hash, revision }, index) => ({ revisionId: revision.id, device: revision.device,
          ...(index > 0 ? { path: recoveryPath(unit, hash) } : {}) })) });
    }
    return true;
  }

  private async readLocal(files: FileManifest): Promise<FileBytes | null> {
    const result = new Map<string, Uint8Array>();
    for (const [path, reference] of Object.entries(files)) {
      this.check();
      let bytes: Uint8Array;
      try {
        bytes = await this.options.local.read(path, this.signal);
      } catch {
        this.check();
        return null;
      }
      if (bytes.length !== reference.size || sha256Hex(bytes) !== reference.hash) return null;
      result.set(path, bytes);
    }
    return result;
  }

  private async upload(bytes: FileBytes, files: FileManifest): Promise<void> {
    const checked = new Set<string>();
    for (const [path, body] of bytes) {
      const { hash, size } = files[path];
      if (checked.has(hash)) continue;
      const key = blobKey(hash);
      this.check();
      const old = await this.options.store.get(key);
      if (old === null) await this.put(key, body);
      else this.verifyBlob(old, hash, size);
      checked.add(hash);
    }
  }

  private async download(files: FileManifest): Promise<FileBytes> {
    const result = new Map<string, Uint8Array>();
    const downloaded = new Map<string, Uint8Array>();
    for (const [path, { hash, size }] of Object.entries(files)) {
      this.check();
      const cached = downloaded.get(hash);
      const bytes = cached ?? await this.options.store.get(blobKey(hash));
      if (!bytes) throw new Error(`Missing blob: ${hash}`);
      if (cached && cached.length !== size) throw new Error(`Invalid blob size: ${hash}`);
      if (!cached) this.verifyBlob(bytes, hash, size);
      downloaded.set(hash, bytes);
      result.set(path, bytes);
    }
    this.check();
    return result;
  }

  private verifyBlob(bytes: Uint8Array, hash: string, size: number): void {
    if (bytes.length !== size || sha256Hex(bytes) !== hash) throw new Error(`Invalid blob content: ${hash}`);
  }

  private async put(key: string, bytes: Uint8Array): Promise<void> {
    this.check();
    await this.options.store.put(key, bytes);
  }
}
