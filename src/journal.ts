import { sha256Hex, utf8 } from './crypto';
import { byteHash, checkCancelled, children, decode, encode, locate, readExact, writeOnce, type RawVault } from './filesystem';
import { CONFIG_PREFIX, validatePathSegment } from './paths';
import { isSha256Id, PLUGINS_PREFIX } from './protocol';
import { fixedPathAllowed, PLUGIN_ID, portableKey } from './settings';
import { recoveryPath, RECOVERY_ROOT, validateUnitManifest } from './units';

export type JournalRole = 'primary' | 'conflict';
export interface Edit {
  path: string;
  role: JournalRole;
  before: Uint8Array | null;
  after: Uint8Array | null;
}
interface Entry {
  path: string;
  role: JournalRole;
  before: string | null;
  after: string | null;
}
interface Index { version: 1 | 2; operationId: string; unit: string; entries: Entry[] }
interface WorkingFiles {
  get(path: string, role: JournalRole, signal?: AbortSignal): Promise<Uint8Array | null>;
  change(path: string, role: JournalRole, before: Uint8Array | null, after: Uint8Array | null, scratch: string,
    beforeMutation: () => Promise<void>, signal?: AbortSignal): Promise<boolean>;
  writable(path: string, role: JournalRole, current: Uint8Array | null): boolean;
}

function plain(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('恢复日志格式错误');
  return value as Record<string, unknown>;
}

export class ApplyJournal {
  private readonly root: string;
  constructor(private readonly fs: RawVault, private readonly configDir: string, private readonly working: WorkingFiles) {
    this.root = `${configDir}/plugins/${PLUGIN_ID}/sync-journal`;
  }

  private pending(id: string): string { return `${this.root}/pending/${id}`; }
  private receipts(): string { return `${this.root}/receipts`; }
  private receipt(id: string): string { return `${this.receipts()}/${id}`; }
  private backup(id: string, phase: 'before' | 'during', path: string): string {
    return `${RECOVERY_ROOT}/backups/${id}/${phase}/${path}`;
  }

  private workingPath(id: string, index: number, phase: 'forward' | 'rollback'): string {
    return `${this.pending(id)}/working/${index}/${phase}`;
  }

  async isApplied(id: string, signal?: AbortSignal): Promise<boolean> {
    if (!isSha256Id(id)) throw new Error('同步回执编号无效');
    const value = await readExact(this.fs, this.receipt(id), signal);
    if (value === null) return false;
    if (decode(value) !== id) throw new Error('同步回执损坏，请检查恢复目录');
    return true;
  }

  private validate(value: unknown, id: string): Index {
    const index = plain(value);
    if ((index.version !== 1 && index.version !== 2) || index.operationId !== id || typeof index.unit !== 'string' || !Array.isArray(index.entries)) {
      throw new Error('恢复日志格式错误');
    }
    const unit = index.unit;
    validateUnitManifest(unit, null);
    const seen = new Set<string>();
    const entries = index.entries.map((item: unknown): Entry => {
      const entry = plain(item);
      const { path, role, before, after } = entry;
      if (typeof path !== 'string' || (role !== 'primary' && role !== 'conflict') ||
        (before !== null && !isSha256Id(before)) || (after !== null && !isSha256Id(after)) || before === after) {
        throw new Error('恢复日志动作格式错误');
      }
      path.split('/').forEach(validatePathSegment);
      if (seen.has(portableKey(path))) throw new Error('恢复日志包含重复路径');
      seen.add(portableKey(path));
      if (role === 'primary') {
        const logical = path.startsWith(`${this.configDir}/`) ? `${CONFIG_PREFIX}${path.slice(this.configDir.length + 1)}` : path;
        this.verifyPrimary(unit, logical);
      } else {
        const expectedPrefix = `${RECOVERY_ROOT}/conflicts/${sha256Hex(utf8(unit))}/`;
        if (!path.startsWith(expectedPrefix)) throw new Error('恢复日志冲突副本路径不正确');
        const [hash, ...parts] = path.slice(expectedPrefix.length).split('/');
        if (!isSha256Id(hash) || !parts.length || !after || before !== null || !path.startsWith(`${recoveryPath(unit, hash)}/`)) {
          throw new Error('恢复日志冲突副本路径不正确');
        }
        this.verifyPrimary(unit, parts.join('/'));
      }
      return { path, role, before, after };
    });
    return { version: index.version, operationId: id, unit, entries };
  }

  private verifyPrimary(unit: string, logical: string): void {
    if (!fixedPathAllowed(logical, this.configDir)) throw new Error('恢复日志尝试访问排除的路径');
    const correct = unit.startsWith('file:') ? logical === unit.slice(5) :
      logical.startsWith(`${PLUGINS_PREFIX}${unit.slice(7)}/`) &&
      portableKey(logical.slice(`${PLUGINS_PREFIX}${unit.slice(7)}/`.length).split('/')[0]) !== 'data.json';
    if (!correct) throw new Error('恢复日志文件不属于待恢复的同步项');
  }

  async commit(id: string, unit: string, edits: readonly Edit[], stillCurrent: () => Promise<boolean>, isComplete: () => Promise<boolean>, signal?: AbortSignal): Promise<boolean> {
    if (await this.isApplied(id, signal)) return true;
    const pending = this.pending(id);
    const index = this.validate({ version: 2, operationId: id, unit, entries: edits.map(({ path, role, before, after }) =>
      ({ path, role, before: byteHash(before), after: byteHash(after) })) }, id);
    for (const [i, edit] of edits.entries()) {
      if (edit.before) await writeOnce(this.fs, this.backup(id, 'before', edit.path), edit.before, signal);
      if (edit.after) await writeOnce(this.fs, `${pending}/stage/${i}`, edit.after, signal);
    }
    if (!await stillCurrent()) {
      await this.clear(pending, signal);
      return false;
    }
    await writeOnce(this.fs, `${pending}/index.json`, encode(index), signal);
    for (const [i, edit] of edits.entries()) {
      const expected = index.entries[i];
      const previous = await this.working.get(edit.path, edit.role, signal);
      if (byteHash(previous) !== expected.before || !this.working.writable(edit.path, edit.role, previous)) {
        await this.rollback(index, signal);
        return false;
      }
      const next = edit.after && await readExact(this.fs, `${pending}/stage/${i}`, signal);
      if (byteHash(next) !== expected.after) throw new Error('同步暂存内容校验失败');
      let started = false;
      const begin = async () => {
        await writeOnce(this.fs, `${pending}/started/${i}`, utf8(id), signal);
        started = true;
      };
      if (!await this.working.change(edit.path, edit.role, previous, next, this.workingPath(id, i, 'forward'), begin, signal)) {
        // A user edit during the marker write can make the guarded change return without writing.
        if (started) await writeOnce(this.fs, `${pending}/skipped/${i}`, utf8(id), signal);
        await this.rollback(index, signal);
        return false;
      }
      if (byteHash(await this.working.get(edit.path, edit.role, signal)) !== expected.after) {
        throw new Error(`写入后校验失败：${edit.path}`);
      }
      await writeOnce(this.fs, `${pending}/verified/${i}`, utf8(id), signal);
    }
    if (!await isComplete()) {
      await this.rollback(index, signal);
      return false;
    }
    await writeOnce(this.fs, this.receipt(id), utf8(id), signal);
    await this.cleanupReceipts(id, signal);
    await this.clear(pending, signal);
    return true;
  }

  private async cleanupReceipts(keep: string, signal?: AbortSignal): Promise<void> {
    for (const path of (await children(this.fs, this.receipts())).files) {
      const id = path.slice(this.receipts().length + 1);
      if (id !== keep && isSha256Id(id) && await locate(this.fs, path, 'file', false, signal)) {
        checkCancelled(signal);
        await this.fs.remove(path);
      }
    }
  }

  private async clear(path: string, signal?: AbortSignal): Promise<void> {
    if (await locate(this.fs, path, 'folder', false, signal)) {
      checkCancelled(signal);
      await this.fs.rmdir(path, true);
    }
  }

  async assertReadyForPreview(signal?: AbortSignal): Promise<void> {
    const folder = `${this.root}/pending`;
    if (!await locate(this.fs, folder, 'folder', false, signal)) return;
    for (const path of (await children(this.fs, folder)).folders) {
      const id = path.slice(folder.length + 1);
      if (!isSha256Id(id) || !await this.isApplied(id, signal)) {
        throw new Error('需要先处理上次中断的本地写入。请重试同步以恢复文件，再预览。');
      }
    }
  }

  async recover(signal?: AbortSignal): Promise<boolean> {
    const folder = `${this.root}/pending`;
    if (!await locate(this.fs, folder, 'folder', false, signal)) return false;
    let rolledBack = false;
    for (const path of (await children(this.fs, folder)).folders) {
      const id = path.slice(folder.length + 1);
      if (!isSha256Id(id)) throw new Error('恢复日志目录名称不正确');
      if (await this.isApplied(id, signal)) { await this.clear(path, signal); continue; }
      const index = await readExact(this.fs, `${path}/index.json`, signal);
      if (!index) {
        if (await locate(this.fs, `${path}/started`, 'folder', false, signal)) throw new Error('恢复日志缺少索引，请保留恢复目录');
        await this.clear(path, signal);
        continue;
      }
      await this.rollback(this.validate(JSON.parse(decode(index)), id), signal);
      rolledBack = true;
    }
    return rolledBack;
  }

  private async rollback(index: Index, signal?: AbortSignal): Promise<void> {
    const id = index.operationId;
    const pending = this.pending(id);
    const actionable: { i: number; entry: Entry; original: Uint8Array | null }[] = [];
    // Validate every backup before changing any working file during recovery.
    for (const [i, entry] of index.entries.entries()) {
      const skipped = await readExact(this.fs, `${pending}/skipped/${i}`, signal);
      if (skipped) {
        if (decode(skipped) !== id) throw new Error('恢复日志跳过标记损坏');
        continue;
      }
      const marker = await readExact(this.fs, `${pending}/started/${i}`, signal);
      if (!marker) continue;
      if (decode(marker) !== id) throw new Error('恢复日志写入标记损坏');
      const original = entry.before === null ? null : await readExact(this.fs, this.backup(id, 'before', entry.path), signal);
      if (byteHash(original) !== entry.before) throw new Error(`恢复副本校验失败：${entry.path}`);
      actionable.push({ i, entry, original });
    }
    for (const { i, entry, original } of actionable.reverse()) {
      const current = await this.working.get(entry.path, entry.role, signal);
      const digest = byteHash(current);
      const forward = this.workingPath(id, i, 'forward');
      const rollback = this.workingPath(id, i, 'rollback');
      const displaced = await readExact(this.fs, `${forward}/previous`, signal);
      const rollbackDisplaced = await readExact(this.fs, `${rollback}/previous`, signal);
      if (displaced && byteHash(displaced) !== entry.before) {
        await this.backupLaterEdit(id, entry.path, displaced, signal);
      }
      if (rollbackDisplaced && byteHash(rollbackDisplaced) !== entry.after) {
        await this.backupLaterEdit(id, entry.path, rollbackDisplaced, signal);
      }
      if (digest === entry.before) continue;
      if (!this.working.writable(entry.path, entry.role, current)) throw new Error(`请关闭编辑中的文件后重试恢复：${entry.path}`);
      const verified = await readExact(this.fs, `${pending}/verified/${i}`, signal);
      const restoringPath = `${pending}/restoring/${i}`;
      const restoring = await readExact(this.fs, restoringPath, signal);
      if ((verified && decode(verified) !== id) || (restoring && decode(restoring) !== id)) {
        throw new Error('恢复日志状态标记损坏');
      }
      if (digest !== entry.after) {
        if (current) await this.backupLaterEdit(id, entry.path, current, signal);
        // Unknown bytes after a verified write belong to a later edit. An unverified write may be partial.
        if (index.version === 2 && verified && !restoring) continue;
      }
      if (rollbackDisplaced && current !== null) await this.clear(rollback, signal);
      const begin = () => writeOnce(this.fs, restoringPath, utf8(id), signal);
      if (!await this.working.change(entry.path, entry.role, current, original, rollback, begin, signal) ||
        byteHash(await this.working.get(entry.path, entry.role, signal)) !== entry.before) throw new Error(`恢复时文件再次变化：${entry.path}`);
    }
    await this.clear(pending, signal);
  }

  private async backupLaterEdit(id: string, path: string, content: Uint8Array, signal?: AbortSignal): Promise<void> {
    const destination = this.backup(id, 'during', path);
    const previous = await readExact(this.fs, destination, signal);
    const digest = byteHash(content);
    const distinct = previous && byteHash(previous) !== digest;
    await writeOnce(this.fs, distinct ? this.backup(id, 'during', `${digest}/${path}`) : destination, content, signal);
  }
}
