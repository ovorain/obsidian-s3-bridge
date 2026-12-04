import { describe, expect, it } from 'vitest';
import { utf8 } from '../src/crypto';
import { blobKey, createRevision, encodeRevision, REVISIONS_PREFIX, revisionKey } from '../src/protocol';
import { RECOVERY_ROOT } from '../src/units';
import { Device, fileUnit, fixedTime, MemoryStore, reference } from './helpers';

const note = 'note.md';
const unit = fileUnit(note);
const installation = 'plugin:example';
const main = '@config/plugins/example/main.js';
const manifest = '@config/plugins/example/manifest.json';
const data = '@config/plugins/example/data.json';

async function connected() {
  const store = new MemoryStore();
  const a = new Device('a', store);
  const b = new Device('b', store);
  a.local.set(note, 'base');
  await a.sync();
  await b.sync();
  return { store, a, b };
}

function revision(path: string, bytes: string | null, parents: string[] = []) {
  return createRevision({ format: 1, unit: fileUnit(path), parents, device: 'remote', time: fixedTime,
    files: bytes === null ? null : { [path]: reference(bytes) } });
}

describe('multi-device sync', () => {
  it('uploads notes and binary attachments, downloads to an empty vault, and repeats without writes', async () => {
    const store = new MemoryStore();
    const a = new Device('a', store);
    const b = new Device('b', store);
    a.local.set(note, '你好 Obsidian');
    a.local.set('asset.bin', Uint8Array.of(0, 255, 13, 128));
    expect(await a.sync()).toMatchObject({ upload: 2, download: 0 });
    expect(await b.sync()).toMatchObject({ upload: 0, download: 2, delete: 0 });
    expect(b.local.text(note)).toBe('你好 Obsidian');
    expect(await b.local.read('asset.bin')).toEqual(Uint8Array.of(0, 255, 13, 128));
    const puts = store.puts.length;
    const aSaves = a.saveCount;
    expect(await a.sync()).toMatchObject({ upload: 0, download: 0, delete: 0 });
    await b.sync();
    expect(store.puts).toHaveLength(puts);
    expect(a.saveCount).toBe(aSaves);
    expect(b.local.applyCount).toBe(2);
  });

  it('merges disjoint files and protects distinct content at the same path on first connection', async () => {
    const store = new MemoryStore();
    const a = new Device('a', store);
    const b = new Device('b', store);
    a.local.set(note, 'first');
    a.local.set('a.md', 'only A');
    b.local.set(note, 'second');
    b.local.set('b.md', 'only B');
    await a.sync();
    expect(await b.sync()).toMatchObject({ upload: 2, conflict: 1, delete: 0 });
    await a.sync();
    expect(a.local.text('b.md')).toBe('only B');
    expect(b.local.text('a.md')).toBe('only A');
    expect(a.local.texts()).toEqual(expect.arrayContaining(['first', 'second']));
    expect(b.local.text(note)).toBe(a.local.text(note));
    expect(store.revisions().filter((head) => head.unit === unit).map((head) => head.parents)).toEqual([[], []]);
  });

  it('uses baseline parents for three offline edits and converges despite skewed clocks', async () => {
    const { store, a, b } = await connected();
    const c = new Device('c', store);
    await c.sync();
    const base = store.revisions()[0];
    a.clock = '2001-01-01T00:00:00Z';
    b.clock = '2099-01-01T00:00:00Z';
    a.local.set(note, 'A edit');
    b.local.set(note, 'B edit');
    c.local.set(note, 'C edit');
    await a.sync();
    await b.sync();
    await c.sync();
    await a.sync();
    await b.sync();
    const fresh = new Device('fresh', store);
    expect(await fresh.sync()).toMatchObject({ upload: 0, conflict: 1, delete: 0 });
    for (const device of [a, b, c, fresh]) {
      expect(device.local.texts()).toEqual(expect.arrayContaining(['A edit', 'B edit', 'C edit']));
      expect(device.local.text(note)).toBe(c.local.text(note));
    }
    expect(store.revisions().slice(1).map((head) => head.parents)).toEqual([[base.id], [base.id], [base.id]]);
    const recoveryPaths = [...fresh.local.recovery.keys()];
    expect(recoveryPaths).toHaveLength(2);
    expect(recoveryPaths.every((path) => path.startsWith(`${RECOVERY_ROOT}/`))).toBe(true);
    const applyCount = fresh.local.applyCount;
    await fresh.sync();
    expect([...fresh.local.recovery.keys()]).toEqual(recoveryPaths);
    expect(fresh.local.applyCount).toBe(applyCount);
  });

  it('propagates a deletion when the other device still has its baseline', async () => {
    const { store, a, b } = await connected();
    a.local.delete(note);
    expect(await a.sync()).toMatchObject({ delete: 1 });
    expect(await b.sync()).toMatchObject({ delete: 1 });
    expect(b.local.text(note)).toBeUndefined();
    expect(store.revisions()).toHaveLength(2);
  });

  it('preserves the live edit when another device deletes an older baseline', async () => {
    const { store, a, b } = await connected();
    b.local.set(note, 'new content');
    await b.sync();
    a.local.delete(note);
    expect(await a.sync()).toMatchObject({ conflict: 1, delete: 1, download: 1 });
    expect(a.local.text(note)).toBe('new content');
    expect(await b.sync()).toMatchObject({ conflict: 1, delete: 0 });
    expect(b.local.text(note)).toBe('new content');
    expect(store.revisions()).toHaveLength(3);
  });

  it('lets two offline deletions converge without a live conflict', async () => {
    const { store, a, b } = await connected();
    a.local.delete(note);
    b.local.delete(note);
    await a.sync();
    expect(await b.sync()).toMatchObject({ conflict: 0, download: 0 });
    expect(b.local.text(note)).toBeUndefined();
    expect(store.revisions().filter((head) => head.files === null)).toHaveLength(2);
  });

  it('coalesces equal content but retains a whole conflicting plugin installation', async () => {
    const { store, a, b } = await connected();
    const c = new Device('c', store);
    a.local.setUnit(installation, { [main]: 'A script', [manifest]: 'A manifest' });
    b.local.setUnit(installation, { [main]: 'B script', [manifest]: 'B manifest' });
    c.local.setUnit(installation, { [main]: 'B script', [manifest]: 'B manifest' });
    a.local.setUnit(fileUnit(data), { [data]: 'config' });
    await a.sync();
    await b.sync();
    await c.sync();
    await a.sync();
    const active = a.local.units.get(installation)!;
    const activeScript = new TextDecoder().decode(active.get(main)!);
    const pairs = [...a.local.recovery.values()].map((bytes) => new TextDecoder().decode(bytes));
    expect(pairs.sort()).toEqual(activeScript === 'A script' ? ['B manifest', 'B script'] : ['A manifest', 'A script']);
    expect(a.local.text(data)).toBe('config');
    expect(store.revisions().filter((item) => item.unit === installation)).toHaveLength(2);
  });

  it('represents rename as a new path and deletion while reusing its blob', async () => {
    const { store, a, b } = await connected();
    a.local.delete(note);
    a.local.set('renamed.md', 'base');
    expect(await a.sync()).toMatchObject({ upload: 1, delete: 1 });
    await b.sync();
    expect(b.local.text(note)).toBeUndefined();
    expect(b.local.text('renamed.md')).toBe('base');
    expect(store.puts.filter((key) => key === blobKey(reference('base').hash))).toHaveLength(1);
  });
});

describe('durability and scope', () => {
  it('retries an ambiguous revision PUT with its exact persisted identity', async () => {
    const { store, a, b } = await connected();
    a.local.set(note, 'queued');
    let queuedKey = '';
    store.putHook = (key, bytes) => {
      if (!key.startsWith(REVISIONS_PREFIX)) return;
      queuedKey = key;
      store.objects.set(key, bytes.slice());
      throw new Error('Response lost after publication');
    };
    await expect(a.sync()).rejects.toThrow('Response lost');
    store.putHook = undefined;
    a.clock = '2026-12-05T00:00:00Z';
    await a.sync();
    await b.sync();
    expect(b.local.text(note)).toBe('queued');
    expect(store.puts.filter((key) => key === queuedKey)).toHaveLength(1);
    expect(store.revisions()).toHaveLength(2);
  });

  it('finishes an unpublished intent before publishing an edit made after interruption', async () => {
    const { store, a, b } = await connected();
    a.local.set(note, 'queued');
    store.putHook = (key) => { if (key.startsWith(REVISIONS_PREFIX)) throw new Error('Offline during publication'); };
    await expect(a.sync()).rejects.toThrow('Offline');
    store.putHook = undefined;
    a.local.set(note, 'newer local content');
    a.clock = '2026-12-05T00:00:00Z';
    await a.sync();
    await b.sync();
    const records = store.revisions();
    expect(records).toHaveLength(3);
    expect(records[2].parents).toEqual([records[1].id]);
    expect(b.local.text(note)).toBe('newer local content');
  });

  it('recovers after a local write failure without republishing the preceding local edit', async () => {
    const { store, a, b } = await connected();
    b.local.set(note, 'remote');
    await b.sync();
    a.local.set(note, 'local');
    a.local.beforeApply = () => { throw new Error('Disk write failed'); };
    await expect(a.sync()).rejects.toThrow('Disk write failed');
    expect(a.local.text(note)).toBe('local');
    expect(store.revisions()).toHaveLength(3);
    a.local.beforeApply = undefined;
    expect(await a.sync()).toMatchObject({ upload: 0, conflict: 1 });
    expect(a.local.texts()).toEqual(expect.arrayContaining(['local', 'remote']));
    expect(store.revisions()).toHaveLength(3);
  });

  it('awaits a prepublish state save and safely retries a failed final apply save', async () => {
    const { store, a, b } = await connected();
    a.local.set(note, 'first attempt');
    a.saveHook = () => { throw new Error('State disk failure'); };
    await expect(a.sync()).rejects.toThrow('State disk failure');
    expect(store.revisions()).toHaveLength(1);
    a.saveHook = undefined;
    await a.sync();
    b.saveHook = () => { if (b.local.text(note) === 'first attempt') throw new Error('Final state disk failure'); };
    await expect(b.sync()).rejects.toThrow('Final state disk failure');
    b.saveHook = undefined;
    await b.sync();
    expect(b.local.text(note)).toBe('first attempt');
    expect(store.revisions()).toHaveLength(2);
  });

  it('propagates a user deletion made after apply completed but final state could not be saved', async () => {
    const { store, a, b } = await connected();
    a.local.set(note, 'received successfully');
    await a.sync();
    const remote = store.revisions().at(-1)!;
    b.saveHook = () => {
      if (b.local.text(note) === 'received successfully') throw new Error('State disk failure');
    };
    await expect(b.sync()).rejects.toThrow('State disk failure');
    expect(b.local.text(note)).toBe('received successfully');
    b.local.delete(note);
    b.saveHook = undefined;
    expect(await b.sync()).toMatchObject({ delete: 1, download: 0 });
    expect(store.revisions().at(-1)).toMatchObject({ files: null, parents: [remote.id] });
    await a.sync();
    expect(a.local.text(note)).toBeUndefined();
    expect(b.local.text(note)).toBeUndefined();
  });

  it('retries conflict copies when an uncompleted apply is followed by a user edit matching its target', async () => {
    const { store, a, b } = await connected();
    b.local.set(note, 'B edit');
    await b.sync();
    a.local.set(note, 'A edit');
    a.local.beforeApply = (change) => {
      expect(new TextDecoder().decode(change.files?.get(note))).toBe('B edit');
      throw new Error('Apply failed before writing');
    };
    await expect(a.sync()).rejects.toThrow('Apply failed before writing');
    expect(a.local.recovery.size).toBe(0);
    a.local.set(note, 'B edit');
    a.local.beforeApply = undefined;
    expect(await a.sync()).toMatchObject({ upload: 0, conflict: 1 });
    expect(a.local.text(note)).toBe('B edit');
    expect(a.local.texts()).toContain('A edit');
    expect(store.revisions()).toHaveLength(3);
  });

  it('does not retry an unpublished deletion after the scan marks the unit unreadable', async () => {
    const { store, a, b } = await connected();
    a.local.delete(note);
    store.putHook = (key) => { if (key.startsWith(REVISIONS_PREFIX)) throw new Error('Offline during publication'); };
    await expect(a.sync()).rejects.toThrow('Offline');
    store.putHook = undefined;
    a.local.set(note, 'base');
    a.local.skipped.set(unit, 'unreadable');
    expect(await a.sync()).toMatchObject({ skipped: 1, delete: 0 });
    await b.sync();
    expect(b.local.text(note)).toBe('base');
    expect(store.revisions()).toHaveLength(1);
  });

  it('does not retry an unpublished deletion after the live head exceeds the current size limit', async () => {
    const { store, a, b } = await connected();
    a.local.delete(note);
    store.putHook = (key) => { if (key.startsWith(REVISIONS_PREFIX)) throw new Error('Offline during publication'); };
    await expect(a.sync()).rejects.toThrow('Offline');
    store.putHook = undefined;
    a.scope = { identity: '2-byte limit', maxFileBytes: 2, includes: () => true };
    expect(await a.sync()).toMatchObject({ skipped: 1, delete: 0 });
    await b.sync();
    expect(b.local.text(note)).toBe('base');
    expect(store.revisions()).toHaveLength(1);
  });

  it('keeps an unreadable unit protected if sync is cancelled while dropping its unpublished deletion', async () => {
    const { store, a, b } = await connected();
    a.local.delete(note);
    store.putHook = (key) => { if (key.startsWith(REVISIONS_PREFIX)) throw new Error('Offline during publication'); };
    await expect(a.sync()).rejects.toThrow('Offline');
    store.putHook = undefined;
    a.local.skipped.set(unit, 'unreadable');
    const controller = new AbortController();
    a.saveHook = (state) => { if (!state.pendingPublish) controller.abort(); };
    await expect(a.engine().sync({ signal: controller.signal })).rejects.toThrow('cancelled');
    a.local.skipped.clear();
    a.saveHook = undefined;
    expect(await a.sync()).toMatchObject({ delete: 0, download: 1 });
    await b.sync();
    expect(b.local.text(note)).toBe('base');
    expect(store.revisions()).toHaveLength(1);
  });

  it('retains the applied baseline when a confirmed upload is followed by a declined local apply', async () => {
    const { store, a, b } = await connected();
    const applied = structuredClone(a.state!.baselines[unit]);
    b.local.set(note, 'remote edit');
    await b.sync();
    a.local.set(note, 'local snapshot');
    a.local.beforeApply = () => a.local.set(note, 'edit after snapshot');
    expect(await a.sync()).toMatchObject({ upload: 1, skipped: 1 });
    expect(a.state!.baselines[unit]).toEqual(applied);
    const snapshot = store.revisions().at(-1)!;
    a.local.beforeApply = undefined;
    await a.sync();
    const successor = store.revisions().at(-1)!;
    expect(successor.parents).toEqual([snapshot.id]);
    expect(a.local.texts()).toEqual(expect.arrayContaining(['remote edit', 'edit after snapshot']));
  });
  it('does not infer a deletion for a disabled and then reenabled unit', async () => {
    const { store, a } = await connected();
    a.scope = { identity: 'disabled', includes: () => false };
    a.local.delete(note);
    expect(await a.sync()).toMatchObject({ upload: 0, download: 0, delete: 0 });
    a.scope = { identity: 'default', includes: () => true };
    expect(await a.sync()).toMatchObject({ download: 1, delete: 0 });
    expect(a.local.text(note)).toBe('base');
    expect(store.revisions()).toHaveLength(1);
  });

  it('skips oversized local and remote units and preserves the baseline for unreadable units', async () => {
    const { store, a, b } = await connected();
    a.scope = { identity: 'two bytes', maxFileBytes: 2, includes: () => true };
    a.local.set(note, 'larger local content');
    expect(await a.sync()).toMatchObject({ upload: 0, download: 0, delete: 0, skipped: 1 });
    b.local.set(note, 'oversized remote');
    await b.sync();
    expect(await a.sync()).toMatchObject({ upload: 0, download: 0, skipped: 1 });
    expect(a.local.text(note)).toBe('larger local content');
    a.scope = { identity: 'default', includes: () => true };
    a.local.skipped.set(unit, 'unreadable');
    expect(await a.sync()).toMatchObject({ skipped: 1 });
    a.local.delete(note);
    a.local.skipped.clear();
    expect(await a.sync()).toMatchObject({ download: 1, delete: 0 });
    expect(a.local.text(note)).toBe('oversized remote');
    expect(store.revisions()).toHaveLength(2);
  });

  it('does not overwrite an edit made after scan and publishes it in the next run', async () => {
    const { store, a, b } = await connected();
    a.local.set(note, 'remote edit');
    await a.sync();
    b.local.beforeApply = () => b.local.set(note, 'while syncing');
    expect(await b.sync()).toMatchObject({ skipped: 1, download: 0 });
    expect(b.local.text(note)).toBe('while syncing');
    b.local.beforeApply = undefined;
    expect(await b.sync()).toMatchObject({ upload: 1, conflict: 1 });
    expect(b.local.texts()).toEqual(expect.arrayContaining(['remote edit', 'while syncing']));
    expect(store.revisions()).toHaveLength(3);
  });

  it('skips a scanned file that disappears before upload, including on the following run', async () => {
    const { store, a } = await connected();
    a.local.set(note, 'changed');
    a.local.beforeRead = () => a.local.delete(note);
    expect(await a.sync()).toMatchObject({ skipped: 1, upload: 0, delete: 0 });
    a.local.beforeRead = undefined;
    expect(await a.sync()).toMatchObject({ download: 1, delete: 0 });
    expect(store.revisions()).toHaveLength(1);
    expect(a.local.text(note)).toBe('base');
  });

  it('uses a fresh device identity and merges after the remote identity changes', async () => {
    const { store, a } = await connected();
    a.local.delete(note);
    a.local.set('only-local.md', 'upload here');
    a.remoteIdentity = 'remote B';
    expect(await a.sync()).toMatchObject({ upload: 1, download: 1, delete: 0 });
    expect(a.local.text(note)).toBe('base');
    expect(store.revisions()[1].device).toBe('a-2');
  });
});

describe('validation and preview', () => {
  it('rejects graph ancestry missing from the listing or crossing unit boundaries', async () => {
    const store = new MemoryStore();
    const a = new Device('a', store);
    a.local.set('new.md', 'must not publish');
    const base = revision(note, null);
    const child = revision(note, null, [base.id]);
    store.objects.set(revisionKey(child.id), encodeRevision(child));
    await expect(a.sync()).rejects.toThrow(/parent/i);
    const other = revision('other.md', null, [base.id]);
    store.objects.set(revisionKey(base.id), encodeRevision(base));
    store.objects.set(revisionKey(other.id), encodeRevision(other));
    await expect(a.sync()).rejects.toThrow(/unit/i);
    expect(store.puts).toEqual([]);
    expect(a.local.applyCount).toBe(0);
  });

  it('aborts before mutations when a previously observed revision is lost', async () => {
    const { store, a } = await connected();
    const base = store.revisions()[0];
    store.objects.delete(revisionKey(base.id));
    a.local.delete(note);
    const puts = store.puts.length;
    await expect(a.sync()).rejects.toThrow(/known|observed/i);
    expect(store.puts).toHaveLength(puts);
  });

  it('validates every plugin blob before the first local apply', async () => {
    const store = new MemoryStore();
    const a = new Device('a', store);
    const b = new Device('b', store);
    a.local.setUnit(installation, { [main]: 'trusted js', [manifest]: 'expected manifest' });
    await a.sync();
    store.objects.set(blobKey(reference('expected manifest').hash), utf8('changed! manifest'));
    await expect(b.sync()).rejects.toThrow(/blob/i);
    expect(b.local.applyCount).toBe(0);
    expect(b.local.units.has(installation)).toBe(false);
  });

  it('skips portable aliases across units and neither overwrites nor publishes them', async () => {
    const { store, a, b } = await connected();
    b.local.set('NOTE.md', 'alias');
    expect(await b.sync()).toMatchObject({ skipped: 2, upload: 0 });
    expect(store.revisions()).toHaveLength(1);
    expect(b.local.text(note)).toBe('base');
    expect(b.local.text('NOTE.md')).toBe('alias');
    const c = new Device('c', store);
    expect(await c.sync()).toMatchObject({ skipped: 0, download: 1 });
    expect(c.local.text(note)).toBe(a.local.text(note));
  });

  it('previews mixed upload, download, deletion, and conflict without mutations or a new identity', async () => {
    const { store, a, b } = await connected();
    a.local.set('remote.md', 'remote');
    a.local.set(note, 'edit A');
    await a.sync();
    b.local.set(note, 'edit B');
    b.local.set('local.md', 'local');
    const puts = store.puts.length;
    const saves = b.saveCount;
    const applies = b.local.applyCount;
    expect(await b.engine().preview()).toMatchObject({ preview: true, upload: 2, conflict: 1 });
    expect(b.local.text('remote.md')).toBeUndefined();
    expect(b.local.applyCount).toBe(applies);
    expect(b.saveCount).toBe(saves);
    expect(store.puts).toHaveLength(puts);
    const c = new Device('c', store);
    await c.engine().preview();
    expect(c.newIdentities).toBe(0);
    expect(c.state).toBeNull();
  });

  it('stops before the next new mutation on cancellation and blocks an overlapping run', async () => {
    const { store, a, b } = await connected();
    a.local.set(note, 'remote');
    await a.sync();
    const controller = new AbortController();
    store.getHook = (key) => { if (key === blobKey(reference('remote').hash)) controller.abort(); };
    const engine = b.engine();
    const doing = engine.sync({ signal: controller.signal });
    await expect(engine.preview()).rejects.toThrow(/running/i);
    await expect(doing).rejects.toThrow(/cancel|abort/i);
    expect(b.local.text(note)).toBe('base');
  });
});
