import type { LocalApply, LocalPort, LocalUnit } from './engine';
import { ApplyJournal, type Edit, type JournalRole } from './journal';
import { byteHash, checkCancelled, children, decode, locate, parentOf, readExact, replaceByRename, UnsafePath, type RawVault } from './filesystem';
import { CONFIG_PREFIX, validateLogicalPath, validatePluginId, validateVaultPath } from './paths';
import { isSha256Id, PLUGINS_PREFIX } from './protocol';
import { fixedPathAllowed, GENERAL_CONFIG, PLUGIN_ID, portableKey, type VaultScope } from './settings';
import { hashUnit, manifestFromBytes, recoveryPath, validateUnitManifest, type FileBytes } from './units';

export type { RawVault } from './filesystem';

export interface NoteOperations {
  createParent(path: string): Promise<void>;
  canChange(path: string, before: Uint8Array | null, after: Uint8Array | null): boolean;
  change(path: string, before: Uint8Array | null, after: Uint8Array | null, stillWritable: () => boolean,
    signal?: AbortSignal): Promise<boolean>;
}

interface AdapterOptions {
  notes?: NoteOperations;
  openEditors?: (path: string) => readonly string[];
  onConfigChanged?: () => void;
}

type Snapshot = { files: FileBytes | null; error?: string; paths?: string[] };
const editableText = (value: string) => value.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const isMarkdown = (path: string): boolean => path.toLowerCase().endsWith('.md');

export class VaultAdapter implements LocalPort {
  private readonly journal: ApplyJournal;
  private readonly pluginsDir: string;

  constructor(private readonly fs: RawVault, private readonly configDir: string, private readonly scope: VaultScope,
    private readonly options: AdapterOptions = {}) {
    validateVaultPath(configDir);
    this.pluginsDir = `${configDir}/plugins`;
    this.journal = new ApplyJournal(fs, configDir, {
      get: (path, _role, signal) => readExact(this.fs, path, signal),
      change: (path, role, before, after, scratch, beforeMutation, signal) =>
        this.writeWorking(path, role, before, after, scratch, beforeMutation, signal),
      writable: (path, role, current) => this.editorsMatch(path, role, current),
    });
  }

  assertReadyForPreview(signal?: AbortSignal): Promise<void> { return this.journal.assertReadyForPreview(signal); }
  recover(signal?: AbortSignal): Promise<boolean> { return this.journal.recover(signal); }
  isApplied(id: string, signal?: AbortSignal): Promise<boolean> { return this.journal.isApplied(id, signal); }

  private physical(logical: string): string {
    validateLogicalPath(logical);
    if (!fixedPathAllowed(logical, this.configDir)) throw new UnsafePath(`同步路径已排除：${logical}`);
    return logical.startsWith(CONFIG_PREFIX) ? `${this.configDir}/${logical.slice(CONFIG_PREFIX.length)}` : validateVaultPath(logical);
  }

  private isNote(path: string, role: JournalRole): boolean {
    return role === 'primary' && !path.startsWith(`${this.configDir}/`);
  }

  private openEditors(path: string, role: JournalRole): readonly string[] {
    return this.isNote(path, role) ? (this.options.openEditors?.(path) ?? []) : [];
  }

  private editorsMatch(path: string, role: JournalRole, current: Uint8Array | null): boolean {
    const editors = this.openEditors(path, role);
    if (!editors.length) return true;
    if (!current || !isMarkdown(path)) return false;
    try { return editors.every((editor) => editableText(editor) === editableText(decode(current))); }
    catch { return false; }
  }

  private async writeWorking(path: string, role: JournalRole, before: Uint8Array | null, after: Uint8Array | null,
    scratch: string, beforeMutation: () => Promise<void>, signal?: AbortSignal): Promise<boolean> {
    const noteOps = this.isNote(path, role) ? this.options.notes : undefined;
    if (after && noteOps && parentOf(path)) {
      await locate(this.fs, path, 'file', false, signal);
      // Vault creates ordinary folders so its cache receives the normal filesystem events.
      let folder = '';
      for (const segment of parentOf(path).split('/')) {
        folder = folder ? `${folder}/${segment}` : segment;
        if (!await locate(this.fs, folder, 'folder', false, signal)) {
          checkCancelled(signal);
          await noteOps.createParent(folder);
        }
      }
    } else if (after) {
      await locate(this.fs, path, 'file', true, signal);
    }
    const current = await readExact(this.fs, path, signal);
    const canWrite = () => this.editorsMatch(path, role, before) && (after !== null || !this.openEditors(path, role).length);
    if (byteHash(current) !== byteHash(before) || !canWrite()) return false;
    checkCancelled(signal);
    if (noteOps?.canChange(path, before, after)) {
      await beforeMutation();
      if (byteHash(await readExact(this.fs, path, signal)) !== byteHash(before) || !canWrite()) return false;
      return noteOps.change(path, before, after, canWrite, signal);
    }
    const changed = await replaceByRename(this.fs, path, before, after, scratch, canWrite, beforeMutation, signal);
    if (!changed) return false;
    if (role === 'primary' && !this.isNote(path, role)) this.options.onConfigChanged?.();
    return true;
  }

  private async getFile(logical: string, signal?: AbortSignal, listingVerified = false): Promise<Uint8Array | null> {
    const path = this.physical(logical);
    if (!listingVerified && !await locate(this.fs, path, 'file', false, signal)) return null;
    checkCancelled(signal);
    const stat = await this.fs.stat(path);
    if (stat?.type !== 'file') throw new UnsafePath(`扫描时文件发生变化：${path}`);
    if (stat.size > this.scope.maxFileBytes) throw new UnsafePath(`超出单文件大小上限：${path}`);
    checkCancelled(signal);
    const bytes = new Uint8Array(await this.fs.readBinary(path));
    if (bytes.length > this.scope.maxFileBytes) throw new UnsafePath(`超出单文件大小上限：${path}`);
    if (!this.editorsMatch(path, 'primary', bytes)) throw new UnsafePath(`编辑器中有未保存的改动：${path}`);
    return bytes;
  }

  async read(path: string, signal?: AbortSignal): Promise<Uint8Array> {
    if (this.scope.excludes(path)) throw new UnsafePath(`同步路径已排除：${path}`);
    const bytes = await this.getFile(path, signal);
    if (!bytes) throw new UnsafePath(`扫描后文件已移除：${path}`);
    return bytes;
  }

  private async pluginSnapshot(unit: string, signal?: AbortSignal): Promise<Snapshot> {
    const id = validatePluginId(unit.slice(7));
    const path = `${this.pluginsDir}/${id}`;
    const logicalRoot = `${PLUGINS_PREFIX}${id}/`;
    const found: string[] = [];
    try {
      if (!await locate(this.fs, path, 'folder', false, signal)) return { files: null };
      const pending = [path];
      while (pending.length) {
        checkCancelled(signal);
        const dir = pending.pop()!;
        const list = await children(this.fs, dir);
        if (this.hasAliases(list)) throw new UnsafePath('安装目录含大小写或 Unicode 重名');
        for (const file of list.files) {
          const relative = file.slice(path.length + 1);
          if (dir === path && relative === 'data.json') continue;
          if (dir === path && portableKey(relative) === 'data.json') throw new UnsafePath('插件 data.json 存在名称别名');
          found.push(`${logicalRoot}${relative}`);
        }
        for (const folder of list.folders) {
          const member = `${logicalRoot}${folder.slice(path.length + 1)}`;
          validateLogicalPath(member);
          if (this.scope.excludes(member) || (dir === path && portableKey(folder.slice(path.length + 1)) === 'data.json')) {
            throw new UnsafePath(`安装目录内有排除或保留路径：${member}`);
          }
          pending.push(folder);
        }
      }
      if (!found.length) return { files: null };
      if (!found.includes(`${logicalRoot}main.js`) || !found.includes(`${logicalRoot}manifest.json`)) {
        throw new UnsafePath('安装缺少 main.js 或 manifest.json');
      }
      const files = new Map<string, Uint8Array>();
      for (const logical of found) {
        if (this.scope.excludes(logical)) throw new UnsafePath(`安装包含排除文件：${logical}`);
        const bytes = await this.getFile(logical, signal, true);
        if (!bytes) throw new UnsafePath(`扫描时文件发生变化：${logical}`);
        files.set(logical, bytes);
      }
      validateUnitManifest(unit, manifestFromBytes(files));
      return { files };
    } catch (error) {
      checkCancelled(signal);
      return { files: null, error: error instanceof UnsafePath ? error.message : '无法安全读取整个插件安装', paths: found };
    }
  }

  private hasAliases(list: { files: string[]; folders: string[] }): boolean {
    const all = [...list.files, ...list.folders];
    return new Set(all.map(portableKey)).size !== all.length;
  }

  private async fileSnapshot(logical: string, signal?: AbortSignal, listed = false): Promise<Snapshot> {
    try {
      const value = await this.getFile(logical, signal, listed);
      return { files: value === null ? null : new Map([[logical, value]]) };
    } catch (error) {
      checkCancelled(signal);
      return { files: null, error: error instanceof UnsafePath ? error.message : '无法读取文件', paths: [logical] };
    }
  }

  async scan(signal?: AbortSignal): Promise<readonly LocalUnit[]> {
    const rows: LocalUnit[] = [];
    const record = (unit: string, snapshot: Snapshot) => {
      if (snapshot.error !== undefined) rows.push({ unit, skipped: snapshot.error, paths: snapshot.paths });
      else if (snapshot.files) rows.push({ unit, files: manifestFromBytes(snapshot.files) });
    };
    if (this.scope.enabled.notes) {
      const pending = [{ dir: '', aliased: false }];
      while (pending.length) {
        checkCancelled(signal);
        const { dir, aliased } = pending.pop()!;
        const list = await children(this.fs, dir);
        const counts = new Map<string, number>();
        for (const entry of [...list.files, ...list.folders]) counts.set(portableKey(entry), 1 + (counts.get(portableKey(entry)) ?? 0));
        for (const file of list.files) {
          if (file.startsWith(CONFIG_PREFIX) || this.scope.excludes(file)) continue;
          try { validateVaultPath(file); } catch { continue; }
          record(`file:${file}`, aliased || counts.get(portableKey(file)) !== 1 ?
            { files: null, error: '路径存在大小写或 Unicode 别名', paths: [file] } : await this.fileSnapshot(file, signal, true));
        }
        for (const folder of list.folders) {
          if (folder.startsWith(CONFIG_PREFIX) || this.scope.excludes(folder)) continue;
          try { validateVaultPath(folder); } catch { continue; }
          pending.push({ dir: folder, aliased: aliased || counts.get(portableKey(folder)) !== 1 });
        }
      }
    }
    if (this.scope.enabled.general && await locate(this.fs, this.configDir, 'folder', false, signal)) {
      const listed = await children(this.fs, this.configDir);
      for (const name of GENERAL_CONFIG) {
        const path = `${CONFIG_PREFIX}${name}`;
        if (!this.scope.includes(`file:${path}`, null)) continue;
        const physical = `${this.configDir}/${name}`;
        if ([...listed.files, ...listed.folders].some((candidate) => portableKey(candidate) === portableKey(physical))) {
          record(`file:${path}`, await this.fileSnapshot(path, signal));
        }
      }
    }
    if ((this.scope.enabled.pluginInstall || this.scope.enabled.pluginData) && await locate(this.fs, this.pluginsDir, 'folder', false, signal)) {
      const listed = await children(this.fs, this.pluginsDir);
      for (const directory of [...listed.folders, ...listed.files]) {
        checkCancelled(signal);
        const id = directory.slice(this.pluginsDir.length + 1);
        try { validatePluginId(id); } catch { continue; }
        if (portableKey(id) === PLUGIN_ID || !fixedPathAllowed(`${PLUGINS_PREFIX}${id}/manifest.json`, this.configDir)) continue;
        const unit = `plugin:${id}`;
        if (this.scope.enabled.pluginInstall) record(unit, await this.pluginSnapshot(unit, signal));
        const data = `${PLUGINS_PREFIX}${id}/data.json`;
        if (this.scope.includes(`file:${data}`, null)) record(`file:${data}`, await this.fileSnapshot(data, signal));
      }
    }
    return rows;
  }

  async apply(input: LocalApply, signal?: AbortSignal): Promise<boolean> {
    const { operationId, unit, files, recoveries } = input;
    checkCancelled(signal);
    if (!isSha256Id(operationId)) throw new Error('同步操作编号无效');
    if (await this.isApplied(operationId, signal)) return true;
    const target = files === null ? null : manifestFromBytes(files);
    validateUnitManifest(unit, target);
    if (!this.scope.includes(unit, null) || !this.scope.includes(unit, target) || !this.completeBundle(unit, files)) return false;
    if (files && [...files.values()].some((value) => value.length > this.scope.maxFileBytes)) return false;
    const snapshot = () => unit.startsWith('plugin:') ? this.pluginSnapshot(unit, signal) : this.fileSnapshot(unit.slice(5), signal);
    const before = await snapshot();
    const stateHash = (s: Snapshot) => hashUnit(s.files && manifestFromBytes(s.files));
    if (before.error || stateHash(before) !== input.expectedHash) return false;
    const edits: Edit[] = [];
    try {
      for (const logical of [...new Set([...(files?.keys() ?? []), ...(before.files?.keys() ?? [])])].sort()) {
        const path = this.physical(logical);
        await locate(this.fs, path, 'file', false, signal);
        const original = before.files?.get(logical) ?? null;
        const replacement = files?.get(logical) ?? null;
        if (replacement === null && this.openEditors(path, 'primary').length) return false;
        if (byteHash(original) !== byteHash(replacement)) edits.push({ path, role: 'primary', before: original, after: replacement });
      }
      for (const copy of recoveries) {
        const logical = new Map<string, Uint8Array>();
        for (const [path, value] of copy.files) {
          if (!path.startsWith(`${copy.path}/`) || value.length > this.scope.maxFileBytes) return false;
          logical.set(path.slice(copy.path.length + 1), value);
        }
        const manifest = manifestFromBytes(logical);
        validateUnitManifest(unit, manifest);
        if (copy.path !== recoveryPath(unit, hashUnit(manifest)!) || !this.scope.includes(unit, manifest) || !this.completeBundle(unit, logical)) return false;
        for (const [path, value] of copy.files) {
          const current = await readExact(this.fs, path, signal);
          if (current && byteHash(current) !== byteHash(value)) return false;
          if (current === null) edits.push({ path, role: 'conflict', before: null, after: value });
        }
      }
    } catch (error) {
      if (error instanceof UnsafePath) return false;
      throw error;
    }
    const matches = (expected: string | null) => async () => {
      const now = await snapshot();
      return now.error === undefined && stateHash(now) === expected;
    };
    const completed = async () => {
      if (!await matches(hashUnit(target))()) return false;
      try {
        for (const copy of recoveries) for (const [path, value] of copy.files) {
          if (byteHash(await readExact(this.fs, path, signal)) !== byteHash(value)) return false;
        }
      } catch (error) {
        if (error instanceof UnsafePath) return false;
        throw error;
      }
      return true;
    };
    return this.journal.commit(operationId, unit, edits, matches(input.expectedHash), completed, signal);
  }

  private completeBundle(unit: string, files: FileBytes | null): boolean {
    if (!files || !unit.startsWith('plugin:')) return true;
    const prefix = `${PLUGINS_PREFIX}${unit.slice(7)}/`;
    return files.has(`${prefix}main.js`) && files.has(`${prefix}manifest.json`);
  }
}
