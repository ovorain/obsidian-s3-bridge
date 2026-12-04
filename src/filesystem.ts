import type { DataAdapter } from 'obsidian';
import { sha256Hex, utf8 } from './crypto';
import { validatePathSegment } from './paths';
import { portableKey } from './settings';

export type RawVault = Pick<DataAdapter, 'list' | 'stat' | 'readBinary' | 'writeBinary' | 'mkdir' | 'remove' | 'rmdir' | 'rename'>;
export type FileKind = 'file' | 'folder';
export class UnsafePath extends Error {}

export function checkCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('同步已取消');
}

export function parentOf(path: string): string { return path.slice(0, Math.max(0, path.lastIndexOf('/'))); }
export const byteHash = (bytes: Uint8Array | null): string | null => bytes === null ? null : sha256Hex(bytes);
export const decode = (bytes: Uint8Array): string => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);

/** A listed child must be an immediate descendant. Avoid adapter path normalization changing the destination. */
export async function children(fs: RawVault, dir: string): Promise<{ files: string[]; folders: string[] }> {
  const { files, folders } = await fs.list(dir);
  for (const path of [...files, ...folders]) {
    if (!path || parentOf(path) !== dir || (dir && !path.startsWith(`${dir}/`))) {
      throw new UnsafePath('Obsidian 返回了无效的目录条目');
    }
  }
  return { files: [...files].sort(), folders: [...folders].sort() };
}

/** Verify exact names at every level, including directories, before touching an existing path or creating it. */
export async function locate(fs: RawVault, path: string, leaf: FileKind, createParents = false,
  signal?: AbortSignal): Promise<boolean> {
  const segments = path.split('/');
  let dir = '';
  for (const [i, segment] of segments.entries()) {
    validatePathSegment(segment);
    checkCancelled(signal);
    const target = dir ? `${dir}/${segment}` : segment;
    const kind = i === segments.length - 1 ? leaf : 'folder';
    const { files, folders } = await children(fs, dir);
    const matchingFiles = files.filter((file) => portableKey(file) === portableKey(target));
    const matchingFolders = folders.filter((folder) => portableKey(folder) === portableKey(target));
    const matching = [...matchingFiles, ...matchingFolders];
    if (matching.length > 0) {
      const expected = kind === 'file' ? matchingFiles : matchingFolders;
      if (matching.length !== 1 || expected[0] !== target) throw new UnsafePath(`路径名称或类型冲突：${target}`);
    } else {
      // Some adapters resolve an alias even when they do not return the same spelling from a listing.
      if (await fs.stat(target)) throw new UnsafePath(`无法确认路径的实际名称：${target}`);
      if (!createParents || kind !== 'folder') return false;
      checkCancelled(signal);
      await fs.mkdir(target);
      checkCancelled(signal);
      const created = await children(fs, dir);
      if (!created.folders.includes(target) || [...created.folders, ...created.files].filter((p) => portableKey(p) === portableKey(target)).length !== 1) {
        throw new UnsafePath(`创建目录后无法确认路径：${target}`);
      }
    }
    dir = target;
  }
  return true;
}

export async function readExact(fs: RawVault, path: string, signal?: AbortSignal): Promise<Uint8Array | null> {
  if (!await locate(fs, path, 'file', false, signal)) return null;
  checkCancelled(signal);
  return new Uint8Array(await fs.readBinary(path));
}

/** Write immutable internal records via a distinct temporary name. */
export async function writeOnce(fs: RawVault, path: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
  const existing = await readExact(fs, path, signal);
  const hash = byteHash(bytes);
  if (existing) {
    if (byteHash(existing) !== hash) throw new Error(`恢复记录的内容异常：${path}`);
    return;
  }
  const scratch = `${path}.partial`;
  await locate(fs, scratch, 'file', true, signal);
  checkCancelled(signal);
  await fs.writeBinary(scratch, new Uint8Array(bytes).buffer);
  if (byteHash(await readExact(fs, scratch, signal)) !== hash) throw new Error(`临时文件校验失败：${path}`);
  if (await locate(fs, path, 'file', false, signal)) throw new Error(`恢复记录已存在：${path}`);
  checkCancelled(signal);
  await fs.rename(scratch, path);
  if (byteHash(await readExact(fs, path, signal)) !== hash) throw new Error(`恢复记录校验失败：${path}`);
}

export function encode(value: unknown): Uint8Array { return utf8(JSON.stringify(value)); }

/** Put a verified file into place through renames. The old file remains in the journal until cleanup. */
export async function replaceByRename(fs: RawVault, path: string, before: Uint8Array | null, after: Uint8Array | null,
  scratch: string, stillWritable: () => boolean, beforeMutation: () => Promise<void>, signal?: AbortSignal): Promise<boolean> {
  const staged = `${scratch}/next`;
  const displaced = `${scratch}/previous`;
  if (after !== null) await writeOnce(fs, staged, after, signal);
  if (before !== null && await locate(fs, displaced, 'file', true, signal)) {
    throw new Error(`同步日志中的原文件已存在：${path}`);
  }
  const matches = async () => byteHash(await readExact(fs, path, signal)) === byteHash(before) && stillWritable();
  if (!await matches()) return false;
  await beforeMutation();
  if (!await matches()) return false;
  if (before !== null) {
    checkCancelled(signal);
    await fs.rename(path, displaced);
    if (byteHash(await readExact(fs, displaced, signal)) !== byteHash(before)) {
      throw new Error(`移动前后文件内容不一致：${path}`);
    }
  }
  if (after !== null) {
    if (await locate(fs, path, 'file', false, signal)) throw new Error(`同步时目标路径出现新文件：${path}`);
    if (!stillWritable()) throw new Error(`同步时文件开始编辑：${path}`);
    checkCancelled(signal);
    await fs.rename(staged, path);
  }
  return true;
}
