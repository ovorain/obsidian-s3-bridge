import { sha256Hex, utf8 } from './crypto';
import type { SyncScope } from './engine';
import { CONFIG_PREFIX, validateLogicalPath, validateVaultPath } from './paths';
import { PLUGINS_PREFIX } from './protocol';
import { type S3Config, s3RemoteIdentity } from './s3';
import { parseSyncState, type SyncState } from './state';
import { isRecoveryPath } from './units';

export const PLUGIN_ID = 's3-bridge';
export const GENERAL_CONFIG = [
  'app.json', 'appearance.json', 'hotkeys.json', 'backlink.json', 'bookmarks.json', 'canvas.json',
  'command-palette.json', 'daily-notes.json', 'graph.json', 'note-composer.json', 'page-preview.json',
  'properties.json', 'slash-command.json', 'templates.json', 'unique-note.json',
] as readonly string[];

export interface BridgeSettings extends S3Config {
  notes: boolean;
  pluginInstall: boolean;
  pluginData: boolean;
  general: boolean;
  startup: boolean;
  intervalMinutes: number;
  exclusions: string;
  maxFileMiB: number;
  sessionToken: string;
  allowHttp: boolean;
}

export const DEFAULT_SETTINGS: Readonly<BridgeSettings> = Object.freeze({
  endpoint: '', region: 'us-east-1', bucket: '', accessKeyId: '', secretAccessKey: '', sessionToken: '', prefix: 's3-bridge',
  forcePathStyle: true, allowHttp: false, notes: true, pluginInstall: false, pluginData: false, general: false,
  startup: false, intervalMinutes: 0, exclusions: '', maxFileMiB: 32,
});

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function parseSettings(value: unknown): BridgeSettings {
  const input = record(value);
  const result = { ...DEFAULT_SETTINGS };
  const strings = ['endpoint', 'region', 'bucket', 'accessKeyId', 'secretAccessKey', 'sessionToken', 'prefix', 'exclusions'] as const;
  const booleans = ['forcePathStyle', 'allowHttp', 'notes', 'pluginInstall', 'pluginData', 'general', 'startup'] as const;
  for (const key of strings) if (typeof input[key] === 'string') result[key] = input[key];
  for (const key of booleans) if (typeof input[key] === 'boolean') result[key] = input[key];
  const interval = input.intervalMinutes;
  if (typeof interval === 'number' && Number.isInteger(interval) && (interval === 0 || (interval >= 5 && interval <= 1440))) {
    result.intervalMinutes = interval;
  }
  const capacity = input.maxFileMiB;
  if (typeof capacity === 'number' && Number.isInteger(capacity) && capacity >= 1 && capacity <= 256) result.maxFileMiB = capacity;
  return result;
}

export function toS3Config(s: BridgeSettings): S3Config {
  return { endpoint: s.endpoint.trim(), region: s.region.trim(), bucket: s.bucket.trim(), prefix: s.prefix.trim(),
    accessKeyId: s.accessKeyId.trim(), secretAccessKey: s.secretAccessKey.trim(), sessionToken: s.sessionToken.trim() || undefined,
    forcePathStyle: s.forcePathStyle, allowHttp: s.allowHttp };
}

function address(s: BridgeSettings): string {
  const config = toS3Config(s);
  try { return s3RemoteIdentity(config); }
  catch { return JSON.stringify([config.endpoint, config.region, config.bucket, config.prefix, config.forcePathStyle, config.allowHttp]); }
}

export class PluginData {
  private current: { settings: BridgeSettings; state: unknown; lastSuccessAt: string | null };
  private writes: Promise<void> = Promise.resolve();

  constructor(raw: unknown, private readonly write: (value: unknown) => Promise<void>) {
    const value = record(raw);
    this.current = { settings: parseSettings(value.settings), state: value.state ?? null,
      lastSuccessAt: typeof value.lastSuccessAt === 'string' && Number.isFinite(Date.parse(value.lastSuccessAt)) ? value.lastSuccessAt : null };
  }

  get settings(): BridgeSettings { return { ...this.current.settings }; }

  get lastSuccessAt(): string | null { return this.current.lastSuccessAt; }

  loadState(): SyncState | null {
    return this.current.state === null ? null : parseSyncState(this.current.state);
  }

  private enqueue(step: () => typeof this.current, signal?: AbortSignal): Promise<void> {
    const work = this.writes.then(async () => {
      if (signal?.aborted) throw new Error('同步已取消');
      const next = step();
      await this.write(next);
      this.current = next;
    });
    this.writes = work.catch(() => {});
    return work;
  }

  updateSettings(settings: BridgeSettings, signal?: AbortSignal): Promise<void> {
    const next = parseSettings(settings);
    return this.enqueue(() => address(next) === address(this.current.settings) ? { ...this.current, settings: next } :
      { settings: next, state: null, lastSuccessAt: null }, signal);
  }

  markSuccess(time: string, expectedRemote: string, signal?: AbortSignal): Promise<void> {
    return this.enqueue(() => {
      if (address(this.current.settings) !== expectedRemote) throw new Error('S3 地址已更改，请重试同步');
      return { ...this.current, lastSuccessAt: time };
    }, signal);
  }

  saveState(state: SyncState, expectedRemote: string, signal?: AbortSignal): Promise<void> {
    return this.enqueue(() => {
      if (address(this.current.settings) !== expectedRemote || state.remoteIdentity !== expectedRemote) {
        throw new Error('S3 地址已更改，请重试同步');
      }
      return { ...this.current, state };
    }, signal);
  }
}

export const portableKey = (path: string): string => path.normalize('NFC').toLowerCase().normalize('NFC');
const fixedFolders = /^(?:cache|caches|tmp|temp)$/;
const fixedFiles = /(?:~|\.tmp|\.temp|\.swp|\.swo)$/;

function isRestrictedPart(part: string): boolean {
  return part.startsWith('.') || fixedFolders.test(part) || fixedFiles.test(part);
}

export function fixedPathAllowed(path: string, configDir: string): boolean {
  const key = portableKey(path);
  if (isRecoveryPath(key) || key === '@config') return false;
  const config = portableKey(configDir);
  if (!path.startsWith(CONFIG_PREFIX)) {
    return key !== config && !key.startsWith(`${config}/`) && !config.startsWith(`${key}/`) &&
      !key.startsWith(CONFIG_PREFIX) && !key.split('/').some(isRestrictedPart);
  }
  if (path.startsWith(PLUGINS_PREFIX)) {
    const [id, ...rest] = path.slice(PLUGINS_PREFIX.length).split('/');
    return Boolean(id && rest.length && portableKey(id) !== PLUGIN_ID && ![id, ...rest].map(portableKey).some(isRestrictedPart));
  }
  return GENERAL_CONFIG.includes(path.slice(CONFIG_PREFIX.length));
}

function matchSegment(pattern: string, name: string): boolean {
  // Glob matching with a single remembered wildcard avoids regex backtracking.
  let p = 0;
  let n = 0;
  let star = -1;
  let consumed = 0;
  while (n < name.length) {
    if (pattern[p] === '?' || pattern[p] === name[n]) { p++; n++; }
    else if (pattern[p] === '*') { star = p++; consumed = n; }
    else if (star !== -1) { p = star + 1; n = ++consumed; }
    else return false;
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}

function matchPath(pattern: string[], path: string[]): boolean {
  let indexes = new Set([0]);
  for (const name of path) {
    const next = new Set<number>();
    for (let index of indexes) {
      while (pattern[index] === '**') next.add(index++);
      if (index === pattern.length || matchSegment(pattern[index], name)) next.add(index + (index < pattern.length ? 1 : 0));
    }
    if (!next.size) return false;
    indexes = next;
  }
  return [...indexes].some((index) => pattern.slice(index).every((part) => part === '**'));
}

function parsePatterns(source: string): string[] {
  if (source.length > 8192) throw new Error('排除规则最多 8192 个字符');
  const patterns = source.split(/\r?\n/).map((line) => portableKey(line.trim().replace(/\/$/, ''))).filter(Boolean);
  for (const pattern of patterns) {
    if (pattern.replace(/[*?]/g, 'x') !== '@config') validateLogicalPath(pattern.replace(/[*?]/g, 'x'));
  }
  return [...new Set(patterns)].sort();
}

export interface VaultScope extends SyncScope {
  maxFileBytes: number;
  enabled: Pick<BridgeSettings, 'notes' | 'pluginInstall' | 'pluginData' | 'general'>;
  excludes(path: string): boolean;
}

export function makeScope(settings: BridgeSettings, configDir: string): VaultScope {
  validateVaultPath(configDir);
  const enabled = { notes: settings.notes, pluginInstall: settings.pluginInstall, pluginData: settings.pluginData, general: settings.general };
  const patterns = parsePatterns(settings.exclusions);
  const splitPatterns = patterns.map((rule) => rule.split('/'));
  const maxFileBytes = settings.maxFileMiB * 1024 * 1024;
  const excludes = (path: string) => !fixedPathAllowed(path, configDir) ||
    splitPatterns.some((rule) => matchPath(rule, portableKey(path).split('/')));
  return {
    enabled, excludes, maxFileBytes,
    identity: sha256Hex(utf8(JSON.stringify([1, configDir, enabled, patterns, maxFileBytes]))),
    includes(unit, files) {
      if (unit.startsWith('plugin:')) {
        const prefix = `${PLUGINS_PREFIX}${unit.slice(7)}`;
        if (!enabled.pluginInstall || !fixedPathAllowed(`${prefix}/manifest.json`, configDir)) return false;
        if (files === null) {
          const segments = portableKey(prefix).split('/');
          return !splitPatterns.some((rule) => {
            if (matchPath(rule, segments)) return true;
            if (rule.some((part) => /[*?]/.test(part))) return false;
            return rule.length > segments.length && segments.every((part, index) => rule[index] === part) && rule[segments.length] !== 'data.json';
          });
        }
        return !Object.keys(files).some(excludes);
      }
      if (!unit.startsWith('file:')) return false;
      const path = unit.slice(5);
      if (excludes(path)) return false;
      if (path.startsWith(PLUGINS_PREFIX)) return enabled.pluginData;
      if (path.startsWith(CONFIG_PREFIX)) return enabled.general;
      return enabled.notes;
    },
  };
}

export function redactError(error: unknown, settings: BridgeSettings): string {
  let message = error instanceof Error ? error.message : String(error);
  message = message.replace(/(?:authorization\s*[:=]\s*)?AWS4-HMAC-SHA256[^\r\n]*/gi, '[已隐藏]')
    .replace(/(?:x-amz-security-token|x-amz-credential|x-amz-signature)\s*[:=]\s*[^&\s]+/gi, '[已隐藏]');
  const secrets = [settings.accessKeyId, settings.secretAccessKey, settings.sessionToken];
  const variants = new Set(secrets.flatMap((secret) => [secret, secret.trim(), encodeURIComponent(secret), encodeURIComponent(secret.trim())]));
  for (const secret of [...variants].sort((a, b) => b.length - a.length)) if (secret) message = message.split(secret).join('[已隐藏]');
  return message.slice(0, 1800);
}
