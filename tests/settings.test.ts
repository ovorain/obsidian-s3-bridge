import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, PluginData, makeScope, parseSettings, redactError, toS3Config } from '../src/settings';
import type { SyncState } from '../src/engine';
import { s3RemoteIdentity } from '../src/s3';

const configured = { ...DEFAULT_SETTINGS, endpoint: 'https://s3.example.test', bucket: 'notebooks',
  accessKeyId: 'public-id', secretAccessKey: 'sensitive-+/secret', sessionToken: 'short secret token' };
const remote = s3RemoteIdentity(toS3Config(configured));
const state: SyncState = { format: 1, deviceId: 'my-device', remoteIdentity: remote, scopeIdentity: 'scope',
  baselines: {}, published: {}, knownHeads: [] };

describe('local plugin settings and state', () => {
  it('uses safe defaults for malformed fields and bounds timers and file sizes', () => {
    expect(parseSettings({ startup: 'true', intervalMinutes: 1e9, maxFileMiB: -3, notes: false, secretAccessKey: ['wrong'] }))
      .toMatchObject({ startup: false, intervalMinutes: 0, maxFileMiB: DEFAULT_SETTINGS.maxFileMiB, notes: false, secretAccessKey: '' });
    expect(parseSettings({ intervalMinutes: 5 })).toMatchObject({ intervalMinutes: 5 });
    expect(parseSettings(null)).toEqual(DEFAULT_SETTINGS);
  });

  it('redacts credentials, their URL encodings, and signed authorization in copyable errors', () => {
    const detail = new Error(`Access ${configured.accessKeyId}, secret ${encodeURIComponent(configured.secretAccessKey)}, ${configured.sessionToken}\nAuthorization: AWS4-HMAC-SHA256 Credential=anything`);
    const text = redactError(detail, configured);
    expect(text).toContain('[已隐藏]');
    for (const value of [configured.accessKeyId, 'secret%2B', configured.sessionToken, 'AWS4-HMAC', 'Credential=']) expect(text).not.toContain(value);
  });

  it('protects both incoming files and tombstones with fixed and user exclusions', () => {
    const s = makeScope({ ...DEFAULT_SETTINGS, general: true, pluginInstall: true, pluginData: true,
      exclusions: 'private/**\n@config/plugins/my-plugin/main.js' }, '.vault-config');
    for (const unit of ['file:.vault-config/secrets', 'file:.obsidian/secret', 'file:s3-bridge-recovery/old', 'file:private/note.md',
      'file:@config/workspace-mobile.json', 'file:@config/community-plugins.json', 'file:@config/plugins/S3-Bridge/data.json', 'plugin:S3-Bridge', 'plugin:my-plugin']) {
      expect(s.includes(unit, null), unit).toBe(false);
    }
    expect(s.includes('file:notes/paper.md', null)).toBe(true);
    expect(s.includes('file:@config/hotkeys.json', null)).toBe(true);
    expect(makeScope(DEFAULT_SETTINGS, '.first').identity).not.toBe(makeScope(DEFAULT_SETTINGS, '.second').identity);
  });

  it('serializes interleaved settings and state writes and preserves baseline across credential rotation', async () => {
    const written: unknown[] = [];
    const data = new PluginData({ settings: configured, state }, async (value) => { written.push(structuredClone(value)); });
    await Promise.all([data.updateSettings({ ...configured, secretAccessKey: 'rotated' }), data.saveState(state, remote)]);
    expect(written).toHaveLength(2);
    expect(written[1]).toMatchObject({ settings: { secretAccessKey: 'rotated' }, state: { deviceId: 'my-device' } });
    const changed = { ...configured, prefix: 'different' };
    await data.updateSettings(changed);
    await expect(data.saveState(state, remote)).rejects.toThrow();
    expect(data.loadState()).toBeNull();
  });

  it('fails closed on a malformed stored baseline', async () => {
    const data = new PluginData({ settings: configured, state: { format: 1 } }, async () => {});
    expect(() => data.loadState()).toThrow();
    await data.updateSettings({ ...configured, startup: true });
    expect(() => data.loadState()).toThrow();
    await data.updateSettings({ ...configured, prefix: 'new-folder' });
    expect(data.loadState()).toBeNull();
  });
});

it('keeps the last successful time across restarts and resets it for a different remote', async () => {
  let saved: unknown;
  const data = new PluginData({ settings: configured, lastSuccessAt: '2026-12-04T00:00:00.000Z' }, async (value) => { saved = value; });
  expect(data.lastSuccessAt).toBe('2026-12-04T00:00:00.000Z');
  await data.markSuccess('2026-12-04T12:00:00.000Z', remote);
  expect(new PluginData(saved, async () => {}).lastSuccessAt).toBe('2026-12-04T12:00:00.000Z');
  await data.updateSettings({ ...configured, prefix: 'elsewhere' });
  expect(data.lastSuccessAt).toBeNull();
});

it('does not disable plugin installation when only its separate data.json is excluded', () => {
  const scope = makeScope({ ...DEFAULT_SETTINGS, pluginInstall: true, pluginData: true,
    exclusions: '@config/plugins/example/data.json' }, '.obsidian');
  expect(scope.includes('plugin:example', null)).toBe(true);
  expect(scope.includes('file:@config/plugins/example/data.json', null)).toBe(false);
});
