import { describe, expect, it, vi } from 'vitest';
import S3Bridge from '../src/main';
import { VaultAdapter, type RawVault } from '../src/vault-adapter';
import { DEFAULT_SETTINGS, makeScope } from '../src/settings';
import { utf8 } from '../src/crypto';
import { hashUnit, manifestFromBytes, recoveryPath } from '../src/units';
import type { LocalApply } from '../src/engine';

const note = 'paper.md';
const cfg = '.custom';
const own = `${cfg}/plugins/s3-bridge`;
const installed = `${cfg}/plugins/example`;
const logical = '@config/plugins/example/';
const id = '3'.repeat(64);
const decoder = new TextDecoder();
const bytes = (files: Record<string, string>) => new Map(Object.entries(files).map(([p, text]) => [p, utf8(text)]));

class MemoryFs implements RawVault {
  files = new Map<string, Uint8Array>();
  folders = new Set<string>(['']);
  onWrite?: (path: string) => void;
  onRename?: (target: string) => void;
  private parent(p: string) { return p.split('/').slice(0, -1).join('/'); }
  add(p: string, value: string) {
    let dir = this.parent(p);
    while (dir) { this.folders.add(dir); dir = this.parent(dir); }
    this.files.set(p, utf8(value));
  }
  text(p: string) { const value = this.files.get(p); return value && decoder.decode(value); }
  async list(p: string) {
    if (!this.folders.has(p)) throw new Error('Missing folder');
    return { files: [...this.files.keys()].filter((x) => this.parent(x) === p),
      folders: [...this.folders].filter((x) => x && this.parent(x) === p) };
  }
  async stat(p: string) {
    const file = this.files.get(p);
    if (file) return { type: 'file' as const, size: file.length, mtime: 0, ctime: 0 };
    if (this.folders.has(p)) return { type: 'folder' as const, size: 0, mtime: 0, ctime: 0 };
    return null;
  }
  async readBinary(p: string) { const value = this.files.get(p); if (!value) throw new Error('Missing file'); return new Uint8Array(value).buffer; }
  async writeBinary(p: string, value: ArrayBuffer) {
    if (!this.folders.has(this.parent(p)) || this.folders.has(p)) throw new Error('Invalid destination');
    this.onWrite?.(p);
    this.files.set(p, new Uint8Array(value));
  }
  async mkdir(p: string) { if (!this.folders.has(this.parent(p)) || this.files.has(p)) throw new Error('Bad mkdir'); this.folders.add(p); }
  async remove(p: string) { if (!this.files.delete(p)) throw new Error('Missing file'); }
  async rmdir(p: string, recursive: boolean) {
    if (!this.folders.has(p) || (!recursive && (await this.list(p)).files.length)) throw new Error('Bad rmdir');
    for (const x of this.files.keys()) if (x.startsWith(`${p}/`)) this.files.delete(x);
    for (const x of this.folders) if (x === p || x.startsWith(`${p}/`)) this.folders.delete(x);
  }
  async rename(p: string, q: string) {
    if (this.files.has(q) || this.folders.has(q)) throw new Error('Destination exists');
    this.onRename?.(q);
    const value = this.files.get(p);
    if (!value || !this.folders.has(this.parent(q))) throw new Error('Bad rename');
    this.files.set(q, value); this.files.delete(p);
  }
}

function setup(overrides: Partial<typeof DEFAULT_SETTINGS> = {}, editor?: (path: string) => readonly string[]) {
  const fs = new MemoryFs();
  fs.add(`${own}/data.json`, 'secret');
  const settings = { ...DEFAULT_SETTINGS, pluginInstall: true, pluginData: true, general: true, ...overrides };
  return { fs, newAdapter: () => new VaultAdapter(fs, cfg, makeScope(settings, cfg), { openEditors: editor }) };
}

function change(unit: string, before: Record<string, string> | null, after: Record<string, string> | null): LocalApply {
  return { operationId: id, unit, expectedHash: before ? hashUnit(manifestFromBytes(bytes(before))) : null,
    files: after ? bytes(after) : null, recoveries: [] };
}

describe('Obsidian filesystem boundary', () => {
  it('maps the actual config directory and keeps plugin installation whole and data.json separate', async () => {
    const { fs, newAdapter } = setup();
    fs.add(note, 'hello');
    fs.add(`${installed}/main.js`, 'code');
    fs.add(`${installed}/manifest.json`, '{}');
    fs.add(`${installed}/icons/icon.svg`, '<svg/>');
    fs.add(`${installed}/data.json`, '{"otherPluginData":true}');
    fs.add(`${cfg}/appearance.json`, '{}');
    fs.add(`${cfg}/workspace.json`, 'layout');
    fs.add(`${cfg}/community-plugins.json`, 'local enable state');
    fs.add('.obsidian/plugins/legacy/data.json', 'old credentials');
    fs.add('s3-bridge-recovery/conflicts/ignore', 'recovery');
    fs.add('A/.git/record', 'history');
    const local = newAdapter();
    const scan = await local.scan();
    expect(scan.map(({ unit }) => unit).sort()).toEqual([
      'file:@config/appearance.json', 'file:@config/plugins/example/data.json', 'file:paper.md', 'plugin:example',
    ]);
    const install = scan.find(({ unit }) => unit === 'plugin:example');
    expect(install && 'files' in install && Object.keys(install.files).sort()).toEqual([
      `${logical}icons/icon.svg`, `${logical}main.js`, `${logical}manifest.json`,
    ]);
    expect(decoder.decode(await local.read(`${logical}data.json`))).toBe('{"otherPluginData":true}');
  });

  it('skips a whole installation if one file is excluded or too large', async () => {
    const { fs, newAdapter } = setup({ exclusions: '@config/plugins/example/private.txt' });
    fs.add(`${installed}/main.js`, 'valid main');
    fs.add(`${installed}/manifest.json`, '{}');
    fs.add(`${installed}/private.txt`, 'private');
    expect(await newAdapter().scan()).toEqual([expect.objectContaining({ unit: 'plugin:example', skipped: expect.any(String) })]);
    const other = setup({ maxFileMiB: 1 });
    other.fs.add(`${installed}/main.js`, 'x'.repeat(1048577));
    other.fs.add(`${installed}/manifest.json`, '{}');
    expect(await other.newAdapter().scan()).toEqual([expect.objectContaining({ unit: 'plugin:example', skipped: expect.any(String) })]);
  });

  it('refuses case or Unicode aliases to existing directories and files', async () => {
    const { fs, newAdapter } = setup();
    fs.folders.add('CAFÉ');
    fs.add('photo.PNG', 'local');
    expect(await newAdapter().apply(change('file:Cafe\u0301/new.md', null, {'Cafe\u0301/new.md': 'remote'}))).toBe(false);
    expect(await newAdapter().apply(change('file:Photo.png', null, { 'Photo.png': 'remote' }))).toBe(false);
    expect(fs.text('photo.PNG')).toBe('local');
    expect(fs.text('Cafe\u0301/new.md')).toBeUndefined();
  });

  it('never overwrites a Markdown editor containing unsaved text', async () => {
    const { fs, newAdapter } = setup({}, () => ['unsaved']);
    fs.add(note, 'disk');
    const local = newAdapter();
    expect(await local.scan()).toEqual([expect.objectContaining({ unit: 'file:paper.md', skipped: expect.any(String) })]);
    expect(await local.apply(change('file:paper.md', { [note]: 'disk' }, { [note]: 'remote' }))).toBe(false);
    expect(fs.text(note)).toBe('disk');
  });

  it('commits a whole bundle, preserves backups, and keeps its receipt after another edit', async () => {
    const { fs, newAdapter } = setup();
    fs.add(`${installed}/main.js`, 'old');
    fs.add(`${installed}/manifest.json`, '{}');
    fs.add(`${installed}/old.txt`, 'obsolete');
    fs.add(`${installed}/data.json`, 'device data');
    const op = change('plugin:example', { [`${logical}main.js`]: 'old', [`${logical}manifest.json`]: '{}', [`${logical}old.txt`]: 'obsolete' },
      { [`${logical}main.js`]: 'new', [`${logical}manifest.json`]: '{}', [`${logical}new.txt`]: 'new asset' });
    expect(await newAdapter().apply(op)).toBe(true);
    expect(fs.text(`${installed}/old.txt`)).toBeUndefined();
    expect(fs.text(`${installed}/data.json`)).toBe('device data');
    expect(fs.text(`s3-bridge-recovery/backups/${id}/before/${installed}/old.txt`)).toBe('obsolete');
    expect(fs.text(`${installed}/new.txt`)).toBe('new asset');
    fs.add(`${installed}/main.js`, 'edited again');
    const restarted = newAdapter();
    await restarted.recover();
    expect(await restarted.isApplied(id)).toBe(true);
    expect(fs.text(`${installed}/main.js`)).toBe('edited again');
  });

  it('on restart rolls back a partial installation and preserves an edit made after interruption', async () => {
    const { fs, newAdapter } = setup();
    fs.add(`${installed}/main.js`, 'old');
    fs.add(`${installed}/manifest.json`, '{}');
    const op = change('plugin:example', { [`${logical}main.js`]: 'old', [`${logical}manifest.json`]: '{}' },
      { [`${logical}a-new.txt`]: 'asset', [`${logical}main.js`]: 'new', [`${logical}manifest.json`]: '{"version":"2"}' });
    fs.onRename = (path) => { if (path === `${installed}/manifest.json`) throw new Error('interrupted'); };
    await expect(newAdapter().apply(op)).rejects.toThrow('interrupted');
    expect(fs.text(`${installed}/main.js`)).toBe('new');
    fs.onRename = undefined;
    fs.add(`${installed}/main.js`, 'user edit after interruption');
    const restarted = newAdapter();
    await restarted.recover();
    expect(await restarted.isApplied(id)).toBe(false);
    expect(fs.text(`${installed}/a-new.txt`)).toBeUndefined();
    expect(fs.text(`${installed}/main.js`)).toBe('user edit after interruption');
    expect(fs.text(`s3-bridge-recovery/backups/${id}/during/${installed}/main.js`)).toBe('user edit after interruption');
    expect(fs.text(`${installed}/manifest.json`)).toBe('{}');
  });

  it('rejects incoming plugin files under the bridge itself and ignores enabled state', async () => {
    const { fs, newAdapter } = setup();
    const local = newAdapter();
    const self = '@config/plugins/s3-bridge/data.json';
    const enabled = '@config/community-plugins.json';
    expect(await local.apply(change(`file:${self}`, null, { [self]: 'unsafe' }))).toBe(false);
    expect(await local.apply(change(`file:${enabled}`, null, { [enabled]: 'unsafe' }))).toBe(false);
    expect(fs.text(`${own}/data.json`)).toBe('secret');
  });
});

describe('apply receipt and race windows', () => {
  it('records a receipt only after primary and alternative files are installed', async () => {
    const { fs, newAdapter } = setup();
    fs.add(note, 'old');
    const alternative = bytes({ [note]: 'alternative' });
    const path = recoveryPath('file:paper.md', hashUnit(manifestFromBytes(alternative))!);
    const destination = `${path}/${note}`;
    const op = change('file:paper.md', { [note]: 'old' }, { [note]: 'primary' });
    op.recoveries = [{ path, files: bytes({ [destination]: 'alternative' }), revisionId: '1'.repeat(64), device: 'B' }];
    fs.onRename = (p) => { if (p === destination) throw new Error('crash before alternative'); };
    await expect(newAdapter().apply(op)).rejects.toThrow('crash before alternative');
    fs.onRename = undefined;
    const restarted = newAdapter();
    await restarted.recover();
    expect(await restarted.isApplied(id)).toBe(false);
    expect(fs.text(note)).toBe('old');
    expect(await restarted.apply(op)).toBe(true);
    expect(fs.text(destination)).toBe('alternative');
    expect(await newAdapter().isApplied(id)).toBe(true);
  });

  it('leaves a new local bundle file added during application for the next run', async () => {
    const { fs, newAdapter } = setup();
    fs.add(`${installed}/main.js`, 'old');
    fs.add(`${installed}/manifest.json`, '{}');
    const op = change('plugin:example', { [`${logical}main.js`]: 'old', [`${logical}manifest.json`]: '{}' },
      { [`${logical}main.js`]: 'new', [`${logical}manifest.json`]: '{}' });
    fs.onRename = (p) => { if (p === `${installed}/main.js`) fs.add(`${installed}/new-local.txt`, 'unscanned'); };
    expect(await newAdapter().apply(op)).toBe(false);
    expect(fs.text(`${installed}/main.js`)).toBe('old');
    expect(fs.text(`${installed}/new-local.txt`)).toBe('unscanned');
    expect(await newAdapter().isApplied(id)).toBe(false);
  });

  it('refuses an open non-Markdown file that might have unsaved edits', async () => {
    const { fs, newAdapter } = setup({}, (path) => path === 'drawing.canvas' ? [''] : []);
    fs.add('drawing.canvas', '{"nodes":[]}');
    const op = change('file:drawing.canvas', { 'drawing.canvas': '{"nodes":[]}' }, { 'drawing.canvas': 'remote' });
    expect(await newAdapter().apply(op)).toBe(false);
    expect(fs.text('drawing.canvas')).toBe('{"nodes":[]}');
  });
});


it('verifies conflict copies again before issuing the receipt', async () => {
  const { fs, newAdapter } = setup();
  fs.add(note, 'old');
  const alternative = bytes({ [note]: 'alternative' });
  const path = recoveryPath('file:paper.md', hashUnit(manifestFromBytes(alternative))!);
  const existing = `${path}/${note}`;
  fs.add(existing, 'alternative');
  fs.onRename = (p) => { if (p === note) fs.add(existing, 'user changed the conflict copy'); };
  const op = change('file:paper.md', { [note]: 'old' }, { [note]: 'primary' });
  op.recoveries = [{ path, files: bytes({ [existing]: 'alternative' }), revisionId: '1'.repeat(64), device: 'B' }];
  expect(await newAdapter().apply(op)).toBe(false);
  expect(await newAdapter().isApplied(id)).toBe(false);
  expect(fs.text(note)).toBe('old');
  expect(fs.text(existing)).toBe('user changed the conflict copy');
});

it('keeps an external edit matching the candidate if it arrived after journaling and before our write', async () => {
  const { fs, newAdapter } = setup();
  fs.add(note, 'old');
  fs.onRename = (p) => { if (p.endsWith('/started/0')) fs.add(note, 'same as remote'); };
  const op = change('file:paper.md', { [note]: 'old' }, { [note]: 'same as remote' });
  expect(await newAdapter().apply(op)).toBe(false);
  expect(fs.text(note)).toBe('same as remote');
  expect(await newAdapter().isApplied(id)).toBe(false);
});

vi.mock('obsidian', () => ({
  App: class {}, FileView: class {}, MarkdownView: class {}, Modal: class {}, Notice: class {},
  Plugin: class {}, PluginSettingTab: class {}, Setting: class {}, Platform: { isDesktopApp: false },
  requestUrl: vi.fn(),
}));

function appDouble(fs: MemoryFs) {
  const statusBar = vi.fn(() => undefined);
  const plugin = Object.assign(new (S3Bridge as unknown as new () => S3Bridge)(), {
    app: {
      vault: {
        adapter: fs, configDir: cfg, getFileByPath: () => null,
        modifyBinary: vi.fn(() => { throw new Error('not indexed'); }),
        delete: vi.fn(() => { throw new Error('not indexed'); }),
      },
      workspace: { iterateAllLeaves: vi.fn(), onLayoutReady: vi.fn() },
    },
    loadData: async () => null, addSettingTab: vi.fn(), addRibbonIcon: vi.fn(), addCommand: vi.fn(),
    addStatusBarItem: statusBar,
  });
  return { plugin, statusBar };
}

describe('working-file recovery across interrupted platform operations', () => {
  it('cannot turn a short write into a publishable plugin installation after restart', async () => {
    const { fs, newAdapter } = setup();
    fs.add(`${installed}/main.js`, 'fully intact old package');
    fs.add(`${installed}/manifest.json`, '{}');
    const op = change('plugin:example', { [`${logical}main.js`]: 'fully intact old package', [`${logical}manifest.json`]: '{}' },
      { [`${logical}main.js`]: 'fully intact new package', [`${logical}manifest.json`]: '{}' });
    let interrupted = false;
    fs.onWrite = (path) => {
      if (path === `${installed}/main.js` || path.includes('/forward/next.partial')) {
        interrupted = true;
        fs.add(path, 'truncated');
        throw new Error('short write');
      }
    };
    await expect(newAdapter().apply(op)).rejects.toThrow('short write');
    expect(interrupted).toBe(true);
    fs.onWrite = undefined;
    const restarted = newAdapter();
    await restarted.recover();
    expect(await restarted.isApplied(id)).toBe(false);
    expect(fs.text(`${installed}/main.js`)).toBe('fully intact old package');
    const row = (await restarted.scan()).find(({ unit }) => unit === 'plugin:example');
    expect(row && 'files' in row && row.files[`${logical}main.js`].size).toBe('fully intact old package'.length);
  });

  it('preserves an edit to the original after staging failed before touching the live file', async () => {
    const { fs, newAdapter } = setup();
    const path = `${installed}/main.js`;
    fs.add(path, 'intact old package');
    fs.add(`${installed}/manifest.json`, '{}');
    fs.onWrite = (destination) => {
      if (!destination.endsWith('/forward/next.partial')) return;
      fs.add(destination, 'short staged bytes');
      throw new Error('staging failed');
    };
    const op = change('plugin:example',
      { [`${logical}main.js`]: 'intact old package', [`${logical}manifest.json`]: '{}' },
      { [`${logical}main.js`]: 'remote update', [`${logical}manifest.json`]: '{}' });
    await expect(newAdapter().apply(op)).rejects.toThrow('staging failed');
    expect(fs.text(path)).toBe('intact old package');
    fs.onWrite = undefined;
    fs.add(path, 'user edit after staging failed');
    const restarted = newAdapter();
    await restarted.recover();
    expect(await restarted.isApplied(id)).toBe(false);
    expect(fs.text(path)).toBe('user edit after staging failed');
    expect(decoder.decode(await restarted.read(`${logical}main.js`))).toBe('user edit after staging failed');
  });

  it('restores the displaced file after an interruption between the two renames', async () => {
    const { fs, newAdapter } = setup();
    fs.add(note, 'original');
    fs.onRename = (target) => { if (target === note) throw new Error('power loss before candidate rename'); };
    await expect(newAdapter().apply(change('file:paper.md', { [note]: 'original' }, { [note]: 'candidate' }))).rejects.toThrow('power loss');
    fs.onRename = undefined;
    expect(fs.text(note)).toBeUndefined();
    const local = newAdapter();
    await local.recover();
    expect(fs.text(note)).toBe('original');
    expect(await local.isApplied(id)).toBe(false);
  });
});

describe('production Obsidian boundary', () => {
  it('applies an update and deletion to an ordinary file missing from the Vault index', async () => {
    const { fs } = setup();
    const path = 'assets/icon.svg';
    fs.add(path, 'local svg');
    const { plugin } = appDouble(fs);
    const local = (plugin as unknown as { adapter(settings: typeof DEFAULT_SETTINGS): VaultAdapter }).adapter(DEFAULT_SETTINGS);
    expect(await local.scan()).toEqual([expect.objectContaining({ unit: 'file:assets/icon.svg', files: expect.any(Object) })]);
    expect(await local.apply(change('file:assets/icon.svg', { [path]: 'local svg' }, { [path]: 'remote svg' }))).toBe(true);
    expect(fs.text(path)).toBe('remote svg');
    expect(await local.apply({ ...change('file:assets/icon.svg', { [path]: 'remote svg' }, null), operationId: '4'.repeat(64) })).toBe(true);
    expect(fs.text(path)).toBeUndefined();
    expect(fs.text(`s3-bridge-recovery/backups/${'4'.repeat(64)}/before/${path}`)).toBe('remote svg');
  });

  it('initializes without a status bar on mobile and keeps the status command', async () => {
    const { fs } = setup();
    const { plugin, statusBar } = appDouble(fs);
    await plugin.onload();
    expect(statusBar).not.toHaveBeenCalled();
    expect(plugin.addCommand).toHaveBeenCalledWith(expect.objectContaining({ id: 'status' }));
  });
});

it('backs up an unverified rename result and restores the previous intact file before another scan', async () => {
  const { fs, newAdapter } = setup();
  fs.add(`${installed}/main.js`, 'intact old');
  fs.add(`${installed}/manifest.json`, '{}');
  fs.onRename = (target) => {
    if (target !== `${installed}/main.js`) return;
    const staged = [...fs.files.keys()].find((path) => path.endsWith('/forward/next'));
    expect(staged).toBeDefined();
    fs.files.delete(staged!);
    fs.add(target, 'short');
    throw new Error('rename interrupted');
  };
  const op = change('plugin:example', { [`${logical}main.js`]: 'intact old', [`${logical}manifest.json`]: '{}' },
    { [`${logical}main.js`]: 'intact new', [`${logical}manifest.json`]: '{}' });
  await expect(newAdapter().apply(op)).rejects.toThrow('rename interrupted');
  fs.onRename = undefined;
  const restarted = newAdapter();
  await restarted.recover();
  expect(fs.text(`${installed}/main.js`)).toBe('intact old');
  expect(fs.text(`s3-bridge-recovery/backups/${id}/during/${installed}/main.js`)).toBe('short');
  expect(await restarted.isApplied(id)).toBe(false);
});

it('can resume rollback after a second interruption between recovery renames', async () => {
  const { fs, newAdapter } = setup();
  fs.add(note, 'old note');
  fs.onRename = (path) => { if (path.endsWith(`/receipts/${id}`)) throw new Error('interrupted before receipt'); };
  await expect(newAdapter().apply(change('file:paper.md', { [note]: 'old note' }, { [note]: 'replacement note' }))).rejects.toThrow('interrupted before receipt');
  fs.onRename = (path) => { if (path === note) throw new Error('interrupted during rollback'); };
  await expect(newAdapter().recover()).rejects.toThrow('interrupted during rollback');
  expect(fs.text(note)).toBeUndefined();
  fs.onRename = undefined;
  await newAdapter().recover();
  expect(fs.text(note)).toBe('old note');
  expect(await newAdapter().isApplied(id)).toBe(false);
});

it('updates indexed UTF-8 Markdown via the public Vault.process API', async () => {
  const { fs } = setup();
  fs.add(note, 'first');
  const { plugin } = appDouble(fs);
  const process = vi.fn(async (_file: unknown, update: (text: string) => string) => fs.add(note, update(fs.text(note)!)));
  Object.assign(plugin.app.vault, { getFileByPath: () => ({ path: note }), process });
  const local = (plugin as unknown as { adapter(settings: typeof DEFAULT_SETTINGS): VaultAdapter }).adapter(DEFAULT_SETTINGS);
  expect(await local.apply(change('file:paper.md', { [note]: 'first' }, { [note]: 'updated' }))).toBe(true);
  expect(process).toHaveBeenCalledOnce();
  expect(fs.text(note)).toBe('updated');
});
