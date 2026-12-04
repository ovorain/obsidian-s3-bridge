import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { validateLogicalPath, validateVaultPath } from '../src/paths';
import {
  blobKey, createRevision, decodeRevision, encodeRevision, revisionKey, validateRevision,
  type RevisionPayload,
} from '../src/protocol';

const hash = 'a'.repeat(64);
const otherHash = 'b'.repeat(64);
const time = '2026-12-04T08:00:00.000Z';
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const note = (path = '笔记/Hello world.md'): RevisionPayload => ({
  format: 1, unit: `file:${path}`, parents: [], device: 'laptop', time,
  files: { [path]: { hash, size: 3 } },
});
const plugin = (files: RevisionPayload['files']): RevisionPayload => ({
  ...note(), unit: 'plugin:example-plugin', files,
});

const referenceId = (canonical: string): string => createHash('sha256').update(canonical).digest('hex');

describe('sync paths', () => {
  it.each([
    '../secret', '/absolute', 'C:/a', 'a\\b', 'a//b', 'a/', 'a/./b', 'a/../b', '',
    'x\u0000y', 'x\u0085y', 'x\ud800y', 'a?.md', 'a*.md', 'a".md', 'a:b', 'a|b', '<x>',
    'dir/NuL.md', 'AuX', 'com1.txt', 'LPT²', 'PRN .txt', 'CONIN$.txt', 'dir/ends.',
    'ends in space ', '@config', '@CONFIG/name',
  ])('rejects unsafe logical path %s', (path) => {
    expect(() => validateLogicalPath(path)).toThrow(/path/i);
  });

  it.each(['LONGNA~1.TXT', 'nested/longna~1.txt', 'PLUGIN~2/main.js', 'nested/AB~123.md'])(
    'rejects a Windows short-name alias in path %s', (path) => {
      expect(() => validateLogicalPath(path)).toThrow(/Windows short name/i);
      expect(() => validateVaultPath(path)).toThrow(/Windows short name/i);
    },
  );

  it.each(['Long Name.txt', 'proposal~1.md', 'report~2.markdown', 'report~2.tar.gz', 'draft~notes.md'])(
    'accepts %s as a regular filename', (path) => {
      expect(validateLogicalPath(path)).toBe(path);
    },
  );

  it('accepts portable paths and reserves the config namespace in physical vault paths', () => {
    expect(validateLogicalPath('笔记/one.md')).toBe('笔记/one.md');
    expect(validateLogicalPath('@config/plugins/valid/data.json')).toBe('@config/plugins/valid/data.json');
    expect(validateVaultPath('archive/@config/local.md')).toBe('archive/@config/local.md');
    expect(() => validateVaultPath('@config/a')).toThrow(/reserved/i);
    expect(() => validateVaultPath('@CONFIG/a')).toThrow(/reserved/i);
  });
});

describe('revision wire format', () => {
  it('derives the ID from canonical UTF-8 JSON without the ID', () => {
    const revision = createRevision(note());
    const canonical = `{"device":"laptop","files":{"笔记/Hello world.md":{"hash":"${hash}","size":3}},"format":1,"parents":[],"time":"${time}","unit":"file:笔记/Hello world.md"}`;
    expect(revision.id).toBe(referenceId(canonical));
    expect(decodeRevision(encodeRevision(revision), revision.id)).toEqual(revision);
    expect(decoder.decode(encodeRevision(revision))).toContain(`"id":"${revision.id}"`);
    expect(blobKey(hash)).toBe(`v1/blobs/${hash}`);
    expect(revisionKey(revision.id)).toBe(`v1/revisions/${revision.id}.json`);
    expect(() => blobKey('../wrong')).toThrow(/hash/i);
    expect(() => revisionKey('../wrong')).toThrow(/id/i);
  });

  it('accepts UTC ISO timestamps with optional fractional seconds', () => {
    for (const time of ['2026-12-04T08:00:00Z', '2026-12-04T08:00:00.25Z']) {
      const revision = createRevision({ ...note(), time });
      expect(decodeRevision(encodeRevision(revision)).time).toBe(time);
    }
  });

  it('sorts plugin files and parent IDs deterministically and normalizes parsed objects', () => {
    const base = '@config/plugins/example-plugin/';
    const main = { hash, size: 0 };
    const manifest = { hash: otherHash, size: 55 };
    const left = createRevision({ ...plugin({ [base + 'manifest.json']: manifest, [base + 'main.js']: main }), parents: [otherHash, hash] });
    const right = createRevision({ ...plugin({ [base + 'main.js']: main, [base + 'manifest.json']: manifest }), parents: [hash, otherHash] });
    expect(left.id).toBe(right.id);
    expect(left.parents).toEqual([hash, otherHash]);
    expect(encodeRevision(left)).toEqual(encodeRevision(right));
    expect(decodeRevision(encoder.encode(JSON.stringify({ ...right, id: right.id }, null, 2)))).toEqual(left);
  });

  it('preserves deletions for both types of unit and isolates plugin data.json', () => {
    expect(createRevision({ ...note(), files: null }).files).toBeNull();
    expect(createRevision(plugin(null)).files).toBeNull();
    const pluginData = createRevision(note('@config/plugins/example-plugin/data.json'));
    expect(decodeRevision(encodeRevision(pluginData)).id).toBe(pluginData.id);
    expect(() => createRevision(note('@config/plugins/example-plugin/main.js'))).toThrow(/unit/i);
    expect(() => createRevision(note('@config/Plugins/example-plugin/main.js'))).toThrow(/unit/i);
    expect(() => createRevision(plugin({ '@config/plugins/example-plugin/Data.JSON': { hash, size: 0 } }))).toThrow(/unit/i);
    expect(() => createRevision(plugin({ '@config/plugins/other-plugin/main.js': { hash, size: 0 } }))).toThrow(/unit/i);
    expect(() => createRevision({ ...plugin(null), unit: 'plugin:../other' })).toThrow(/plugin/i);
  });

  it('rejects file maps that collide on disk', () => {
    const base = '@config/plugins/example-plugin/';
    const ref = { hash, size: 1 };
    expect(() => createRevision(plugin({ [base + 'Main.js']: ref, [base + 'main.js']: ref }))).toThrow(/collid/i);
    expect(() => createRevision(plugin({ [base + 'café']: ref, [base + 'cafe\u0301']: ref }))).toThrow(/collid/i);
    expect(() => createRevision(plugin({ [base + 'x']: ref, [base + 'X/y']: ref }))).toThrow(/collid/i);
    expect(() => createRevision(plugin({ [base + 'assets/a']: ref, [base + 'Assets/b']: ref }))).toThrow(/collid/i);
  });

  it('rejects a plugin revision with both a long name and its Windows short name', () => {
    const base = '@config/plugins/example-plugin/';
    const longName = `${base}Long Name.txt`;
    const alias = `${base}LONGNA~1.TXT`;
    const reference = `{"hash":"${hash}","size":1}`;
    const canonical = `{"device":"laptop","files":{"${alias}":${reference},"${longName}":${reference}},"format":1,"parents":[],"time":"${time}","unit":"plugin:example-plugin"}`;
    const wire = `{"id":"${referenceId(canonical)}",${canonical.slice(1)}`;
    expect(() => decodeRevision(encoder.encode(wire))).toThrow(/Windows short name/i);
  });

  it('treats prototype names as plain filenames and rejects inherited metadata', () => {
    const revision = createRevision(note('__proto__'));
    const parsed = decodeRevision(encodeRevision(revision));
    expect(Object.getPrototypeOf(parsed.files)).toBeNull();
    expect(parsed.files?.['__proto__']).toEqual({ hash, size: 3 });
    expect(() => validateRevision(Object.create(createRevision(note())))).toThrow(/revision/i);
  });

  it('rejects malformed revisions and verifies the bytes against the requested object ID', () => {
    const valid = createRevision(note('x.md'));
    const decode = (value: unknown) => decodeRevision(encoder.encode(JSON.stringify(value)));
    const malformed = [
      null, [], { ...valid, format: 2 }, { ...valid, id: 'other' },
      { ...valid, device: '' }, { ...valid, time: '2026-02-30T00:00:00.000Z' },
      { ...valid, parents: [hash, hash] }, { ...valid, parents: [valid.id] },
      { ...valid, unit: 'other' }, { ...valid, files: {} }, { ...valid, files: [] },
      { ...valid, files: { 'x.md': { hash, size: -1 } } },
      { ...valid, files: { 'x.md': { hash, size: Number.MAX_SAFE_INTEGER + 1 } } },
      { ...valid, files: { 'x.md': { hash, size: 1, extra: true } } },
      { ...valid, files: { 'x.md': { hash: '../wrong', size: 0 } } },
      { ...valid, files: { 'y.md': { hash, size: 0 } } },
      { ...valid, files: { '../x.md': { hash, size: 0 } } },
      { ...valid, files: { 'x.md': { hash, size: 4 } } },
    ];
    for (const value of malformed) expect(() => decode(value)).toThrow();
    expect(() => decodeRevision(encoder.encode('{not JSON}'))).toThrow(/JSON/i);
    expect(() => decodeRevision(new Uint8Array([0xff]))).toThrow(/UTF-8/i);
    expect(() => decodeRevision(encodeRevision(valid), otherHash)).toThrow(/id/i);
  });
});
