import { FileView, MarkdownView, Notice, Plugin, requestUrl, type RequestUrlParam, type Vault } from 'obsidian';
import { hex, utf8 } from './crypto';
import { SyncEngine, type SyncReport } from './engine';
import { byteHash, checkCancelled, decode, UnsafePath } from './filesystem';
import { BridgeSettingTab, BridgeStatusModal, formatReport, type BridgeStatus, type RunMode } from './interface';
import { S3ObjectStore, s3RemoteIdentity } from './s3';
import { makeScope, PluginData, redactError, toS3Config, type BridgeSettings } from './settings';
import { VaultAdapter, type NoteOperations } from './vault-adapter';

const DIAGNOSTIC_KEY = 'v1/diagnostics/connection';
const DIAGNOSTIC_BODY = utf8('S3 Bridge connection check v1\n');

const modes: Record<RunMode, string> = { sync: '同步', preview: '预览', test: '测试连接' };

function noteOperations(vault: Vault): NoteOperations {
  return {
    async createParent(path) { await vault.createFolder(path); },
    async change(path, before, after, stillWritable, signal) {
      const file = vault.getFileByPath(path);
      if ((before !== null) !== (file !== null) || !stillWritable()) return false;
      checkCancelled(signal);
      if (!file && after !== null) {
        await vault.createBinary(path, new Uint8Array(after).buffer);
      } else if (file && after === null) {
        await vault.delete(file);
      } else if (file && before && after) {
        let text: string | undefined;
        if (path.toLowerCase().endsWith('.md')) {
          try { text = decode(after); } catch { /* Preserve non-UTF-8 Markdown as binary. */ }
        }
        if (text === undefined) {
          await vault.modifyBinary(file, new Uint8Array(after).buffer);
        } else {
          const expected = byteHash(before);
          const replacement = text;
          try {
            await vault.process(file, (previous) => {
              checkCancelled(signal);
              if (!stillWritable() || byteHash(utf8(previous)) !== expected) throw new UnsafePath('编辑中的笔记已有更新');
              return replacement;
            });
          } catch (error) {
            if (error instanceof UnsafePath) return false;
            throw error;
          }
        }
      }
      return true;
    },
  };
}

function cancellableWait(milliseconds: number, signal: AbortSignal): Promise<void> {
  checkCancelled(signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => { window.clearTimeout(timer); reject(new Error('同步已取消')); };
    const timer = window.setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, milliseconds);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export default class S3Bridge extends Plugin {
  private readonly lifetime = new AbortController();
  private data!: PluginData;
  private initialization!: Promise<void>;
  private busy = false;
  private interval: number | undefined;
  private phase = '正在启动';
  private lastError: string | null = null;
  private lastReport: SyncReport | null = null;
  private latestConflicts: SyncReport['changes'] = [];
  private needsReload = false;
  private statusEl: HTMLElement | undefined;

  get bridgeSettings(): BridgeSettings { return this.data.settings; }

  async onload(): Promise<void> {
    const saved = await this.loadData();
    checkCancelled(this.lifetime.signal);
    this.data = new PluginData(saved, (next) => this.saveData(next));
    this.addSettingTab(new BridgeSettingTab(this.app, this));
    this.addRibbonIcon('refresh-cw', 'S3 Bridge · 立即同步', () => void this.run('sync'));
    this.addCommand({ id: 'sync-now', name: '立即同步', callback: () => void this.run('sync') });
    this.addCommand({ id: 'preview', name: '预览变更', callback: () => void this.run('preview') });
    this.addCommand({ id: 'test-connection', name: '测试连接', callback: () => void this.run('test') });
    this.addCommand({ id: 'status', name: '查看同步状态与恢复路径', callback: () => this.openStatus() });
    this.statusEl = this.addStatusBarItem();
    const statusButton = this.statusEl.createEl('button', { cls: 's3-bridge-status-button' });
    statusButton.setAttribute('aria-label', '查看 S3 Bridge 同步状态');
    this.registerDomEvent(statusButton, 'click', () => this.openStatus());
    this.initialization = this.startupRecovery();
    this.refreshStatus();
    this.app.workspace.onLayoutReady(() => {
      void this.initialization.then(() => {
        if (this.lifetime.signal.aborted) return;
        this.schedule();
        if (this.bridgeSettings.startup) void this.run('sync', true);
      });
    });
  }

  onunload(): void {
    this.lifetime.abort();
    if (this.interval !== undefined) window.clearInterval(this.interval);
  }

  status(): BridgeStatus {
    return { phase: this.phase, lastSuccessAt: this.data.lastSuccessAt, error: this.lastError,
      report: this.lastReport, conflicts: this.latestConflicts, needsReload: this.needsReload };
  }

  openStatus(): void { new BridgeStatusModal(this.app, this.status()).open(); }

  private refreshStatus(): void {
    const button = this.statusEl?.querySelector('button');
    if (button) {
      button.textContent = `S3 Bridge · ${this.phase}`;
      button.title = this.data.lastSuccessAt ? `上次成功：${new Date(this.data.lastSuccessAt).toLocaleString()}` : '查看同步状态与恢复路径';
    }
  }

  private setPhase(phase: string): void { this.phase = phase; this.refreshStatus(); }

  private async startupRecovery(): Promise<void> {
    try {
      // A bad user exclusion should not prevent recovery of a prior transaction.
      const recovered = await this.adapter({ ...this.bridgeSettings, exclusions: '' }).recover(this.lifetime.signal);
      if (this.lifetime.signal.aborted) return;
      this.setPhase('待命');
      if (recovered) new Notice('S3 Bridge 已处理上次中断的本地写入。可以在同步状态中查看恢复路径。', 7000);
      if (this.needsReload) this.reloadNotice();
    } catch (error) {
      if (this.lifetime.signal.aborted) return;
      this.lastError = redactError(error, this.bridgeSettings);
      this.setPhase('需恢复');
      new Notice('S3 Bridge 需要恢复本地文件。请查看同步状态。', 7000);
    }
  }

  private schedule(): void {
    if (this.interval !== undefined) window.clearInterval(this.interval);
    const minutes = this.bridgeSettings.intervalMinutes;
    this.interval = minutes > 0 ? window.setInterval(() => void this.run('sync', true), minutes * 60_000) : undefined;
  }

  async updateSettings(settings: BridgeSettings): Promise<void> {
    if (this.busy) throw new Error('请等待当前任务结束后再保存设置');
    this.busy = true;
    try {
      await this.initialization;
      const config = toS3Config(settings);
      if (config.endpoint && config.bucket) s3RemoteIdentity(config);
      makeScope(settings, this.app.vault.configDir);
      await this.data.updateSettings(settings, this.lifetime.signal);
      if (this.lifetime.signal.aborted) return;
      this.lastReport = null;
      this.latestConflicts = [];
      this.lastError = null;
      this.setPhase('待命');
      this.schedule();
    } finally { this.busy = false; }
  }

  async run(mode: RunMode, automatic = false): Promise<void> {
    if (this.busy || this.lifetime.signal.aborted) {
      if (!automatic && !this.lifetime.signal.aborted) new Notice('S3 Bridge 正在处理另一项任务');
      return;
    }
    this.busy = true;
    const settings = this.bridgeSettings;
    const signal = this.lifetime.signal;
    let changedConfig = false;
    try {
      await this.initialization;
      checkCancelled(signal);
      const config = toS3Config(settings);
      if (!config.endpoint || !config.bucket || !config.accessKeyId || !config.secretAccessKey) {
        throw new Error('请在 S3 Bridge 设置中填写 Endpoint、Bucket、Access Key ID 和 Secret Access Key');
      }
      const scope = makeScope(settings, this.app.vault.configDir);
      const store = new S3ObjectStore(config, async (request) => {
        checkCancelled(signal);
        const response = await requestUrl({ ...request, throw: false } as RequestUrlParam);
        return { status: response.status, headers: response.headers, body: response.arrayBuffer };
      }, { sleep: (milliseconds) => cancellableWait(milliseconds, signal) });
      this.lastError = null;
      if (mode === 'test') {
        this.setPhase('测试连接中');
        await store.list('v1/diagnostics/');
        checkCancelled(signal);
        await store.put(DIAGNOSTIC_KEY, DIAGNOSTIC_BODY);
        checkCancelled(signal);
        if (byteHash(await store.get(DIAGNOSTIC_KEY)) !== byteHash(DIAGNOSTIC_BODY)) throw new Error('S3 诊断对象的读回内容不一致');
        checkCancelled(signal);
        this.setPhase('连接成功');
        new Notice('S3 Bridge 连接测试通过。可以运行预览。');
        return;
      }
      const local = this.adapter(settings, () => { changedConfig = true; this.needsReload = true; });
      if (mode === 'sync') {
        this.setPhase('检查本地恢复');
        const recovered = await local.recover(signal);
        if (recovered) new Notice('S3 Bridge 已处理上次中断的本地写入。');
      } else {
        await local.assertReadyForPreview(signal);
      }
      const identity = s3RemoteIdentity(config);
      const engine = new SyncEngine({ store, local, scope, remoteIdentity: identity,
        loadState: async () => this.data.loadState(), saveState: (state) => this.data.saveState(state, identity, signal),
        createDeviceId: () => hex(globalThis.crypto.getRandomValues(new Uint8Array(16))) });
      this.setPhase(mode === 'preview' ? '正在扫描与预览' : '正在比较与同步');
      const report = await (mode === 'preview' ? engine.preview({ signal }) : engine.sync({ signal }));
      checkCancelled(signal);
      this.lastReport = report;
      if (mode === 'sync') {
        const conflicts = report.changes.filter(({ kind }) => kind === 'conflict');
        if (conflicts.length) this.latestConflicts = conflicts;
        await this.data.markSuccess(new Date().toISOString(), identity, signal);
        checkCancelled(signal);
      }
      this.setPhase(mode === 'preview' ? '预览完成' : '同步完成');
      if (mode === 'preview') this.openStatus();
      else if (!automatic || report.upload || report.download || report.delete || report.conflict || report.skipped) {
        new Notice(`S3 Bridge ${formatReport(report)}${report.conflict ? '。可在同步状态中查看冲突。' : ''}`, 5500);
      }
    } catch (error) {
      if (signal.aborted) return;
      this.lastError = redactError(error, settings);
      this.setPhase(`${modes[mode]}失败`);
      new Notice(`S3 Bridge ${modes[mode]}失败。请查看同步状态。`, 6500);
      if (!automatic && mode !== 'sync') this.openStatus();
    } finally {
      this.busy = false;
      if (!signal.aborted && changedConfig) this.reloadNotice();
    }
  }

  private reloadNotice(): void {
    new Notice('S3 Bridge 更新了插件或 Obsidian 配置。请重新加载 Obsidian，再按需启用已安装的插件。', 10000);
  }

  private adapter(settings: BridgeSettings, onConfigChanged = () => { this.needsReload = true; }): VaultAdapter {
    const { vault, workspace } = this.app;
    return new VaultAdapter(vault.adapter, vault.configDir, makeScope(settings, vault.configDir), {
      onConfigChanged, notes: noteOperations(vault),
      openEditors(path) {
        const editors: string[] = [];
        workspace.iterateAllLeaves(({ view }) => {
          if (view instanceof MarkdownView && view.file?.path === path) editors.push(view.editor.getValue());
          else if (view instanceof FileView && view.file?.path === path) editors.push('');
        });
        return editors;
      },
    });
  }
}
