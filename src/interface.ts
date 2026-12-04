import { App, Modal, Notice, PluginSettingTab, Setting, type Plugin } from 'obsidian';
import type { SyncChange, SyncReport } from './engine';
import { parseSettings, redactError, type BridgeSettings } from './settings';
import { RECOVERY_ROOT } from './units';

export type RunMode = 'sync' | 'preview' | 'test';
export interface BridgeStatus {
  phase: string;
  lastSuccessAt: string | null;
  error: string | null;
  report: SyncReport | null;
  conflicts: SyncChange[];
  needsReload: boolean;
}
interface Controls extends Plugin {
  bridgeSettings: BridgeSettings;
  status(): BridgeStatus;
  openStatus(): void;
  updateSettings(settings: BridgeSettings): Promise<void>;
  run(mode: RunMode): Promise<void>;
}

export function formatReport(report: SyncReport): string {
  return `上传 ${report.upload} · 下载 ${report.download} · 删除 ${report.delete} · 冲突 ${report.conflict} · 跳过 ${report.skipped}`;
}

function formatChange(change: SyncChange): string {
  switch (change.kind) {
    case 'upload': return '上传';
    case 'download': return '下载';
    case 'delete': return change.direction === 'local' ? '从本地删除' : '向远端发布删除';
    case 'conflict': return change.includesDeletion ? '冲突，含删除版本' : '冲突';
    case 'skipped': return '跳过';
  }
}

async function copyText(text: string): Promise<void> {
  try { await navigator.clipboard.writeText(text); new Notice('已复制'); }
  catch { new Notice('无法自动复制，请长按或选择文本后复制'); }
}

function showChanges(target: HTMLElement, changes: readonly SyncChange[]): void {
  const list = target.createEl('ul', { cls: 's3-bridge-changes' });
  for (const change of changes) {
    const line = list.createEl('li');
    line.createEl('strong', { text: formatChange(change) });
    line.createEl('code', { text: change.unit.startsWith('file:') ? change.unit.slice(5) : change.unit });
    if (change.paths.length && (change.paths.length > 1 || change.unit.startsWith('plugin:'))) {
      const paths = line.createEl('details');
      paths.createEl('summary', { text: `${change.paths.length} 个文件` });
      for (const path of change.paths) paths.createEl('code', { text: path });
    }
    if (change.kind === 'skipped') line.createEl('div', { text: change.reason, cls: 's3-bridge-muted' });
    if (change.kind === 'conflict') {
      for (const { device, revisionId, path } of change.versions) {
        const version = line.createDiv({ cls: 's3-bridge-version' });
        version.createSpan({ text: `${path ? '副本' : '主版本'} · 设备 ${device} · ${revisionId.slice(0, 12)}` });
        if (path) {
          version.createEl('code', { text: path });
          version.createEl('button', { text: '复制路径' }).addEventListener('click', () => void copyText(path));
        }
      }
    }
  }
}

export class BridgeStatusModal extends Modal {
  constructor(app: App, private readonly status: BridgeStatus) { super(app); }

  onOpen(): void {
    this.titleEl.setText(this.status.report?.preview ? 'S3 Bridge 预览' : 'S3 Bridge 同步状态');
    const content = this.contentEl;
    content.addClass('s3-bridge-status');
    content.createEl('p', { text: this.status.phase });
    const time = this.status.lastSuccessAt;
    content.createEl('p', { text: time ? `上次成功同步 · ${new Date(time).toLocaleString()}` : '暂无成功同步记录', cls: 's3-bridge-muted' });
    if (this.status.error) {
      content.createEl('pre', { text: this.status.error, cls: 's3-bridge-error' });
      const error = this.status.error;
      content.createEl('button', { text: '复制错误摘要' }).addEventListener('click', () => void copyText(error));
    }
    if (this.status.needsReload) content.createEl('p', { cls: 's3-bridge-callout', text: '插件或 Obsidian 配置已更新。请重新加载 Obsidian，再按需启用已安装的插件。' });
    const report = this.status.report;
    if (report) {
      content.createEl('p', { text: formatReport(report), cls: 's3-bridge-counts' });
      if (report.preview) content.createEl('p', { text: '预览只读取本地和远端。确认这些变更后，可执行立即同步。', cls: 's3-bridge-muted' });
      if (report.changes.length) showChanges(content, report.changes);
      else content.createEl('p', { text: '没有待处理的变更。' });
    }
    if (this.status.conflicts.length && (report?.preview || !report?.changes.some(({ kind }) => kind === 'conflict'))) {
      content.createEl('h3', { text: '本次启动期间最近一次同步发现的冲突' });
      showChanges(content, this.status.conflicts);
    }
    content.createEl('h3', { text: '恢复文件' });
    content.createEl('p', { text: '在仓库的恢复目录中查找副本。关闭原文件后，可先将需要的版本复制到测试文件夹核对，再覆盖原路径。' });
    for (const [label, path] of [['覆盖或删除前的备份', `${RECOVERY_ROOT}/backups/`], ['冲突副本', `${RECOVERY_ROOT}/conflicts/`]]) {
      const row = content.createDiv({ cls: 's3-bridge-recovery-row' });
      row.createSpan({ text: label });
      row.createEl('code', { text: path });
      row.createEl('button', { text: '复制路径' }).addEventListener('click', () => void copyText(path));
    }
  }

  onClose(): void { this.contentEl.empty(); }
}

export class BridgeSettingTab extends PluginSettingTab {
  private dirty = false;
  constructor(app: App, private readonly controls: Controls) { super(app, controls); }

  display(): void {
    const { containerEl: root } = this;
    root.empty();
    root.addClass('s3-bridge-settings');
    let draft = this.controls.bridgeSettings;
    let interval = String(draft.intervalMinutes);
    let size = String(draft.maxFileMiB);
    this.dirty = false;
    const hint = root.createDiv({ cls: 's3-bridge-settings-hint', text: '修改设置后点「保存设置」。首次配置请依次测试连接、预览变更。' });
    hint.setAttribute('aria-live', 'polite');
    const mark = () => { this.dirty = true; hint.setText('还有未保存的设置。'); };
    const set = <K extends keyof BridgeSettings>(key: K, value: BridgeSettings[K]) => { draft[key] = value; mark(); };
    const head = (text: string) => { new Setting(root).setName(text).setHeading(); };
    const field = (name: string, key: keyof Pick<BridgeSettings, 'endpoint' | 'region' | 'bucket' | 'prefix' | 'accessKeyId' | 'secretAccessKey' | 'sessionToken'>,
      description: string, placeholder = '', secret = false) => {
      new Setting(root).setName(name).setDesc(description).addText((input) => {
        input.setValue(draft[key]).setPlaceholder(placeholder).onChange((value) => set(key, value));
        input.inputEl.autocomplete = 'off';
        input.inputEl.spellcheck = false;
        input.inputEl.autocapitalize = 'off';
        if (secret) input.inputEl.type = 'password';
      });
    };
    const toggle = (name: string, key: keyof Pick<BridgeSettings, 'forcePathStyle' | 'allowHttp' | 'notes' | 'pluginInstall' | 'pluginData' | 'general' | 'startup'>,
      description: string) => {
      new Setting(root).setName(name).setDesc(description).addToggle((component) => component.setValue(draft[key]).onChange((value) => set(key, value)));
    };

    const save = new Setting(root).setName('操作');
    save.addButton((button) => button.setButtonText('保存设置').setCta().onClick(async () => {
      button.setDisabled(true);
      try {
        const parsedInterval = Number(interval);
        const parsedSize = Number(size);
        if (!/^\d+$/.test(interval.trim()) || (parsedInterval !== 0 && (parsedInterval < 5 || parsedInterval > 1440))) {
          throw new Error('自动同步间隔填 0 或 5 到 1440 之间的整数');
        }
        if (!/^\d+$/.test(size.trim()) || parsedSize < 1 || parsedSize > 256) throw new Error('文件大小上限填 1 到 256 之间的整数');
        await this.controls.updateSettings(parseSettings({ ...draft, intervalMinutes: parsedInterval, maxFileMiB: parsedSize }));
        this.dirty = false;
        hint.setText('设置已保存。');
        new Notice('S3 Bridge 设置已保存');
      } catch (error) {
        hint.setText(redactError(error, draft));
      } finally { button.setDisabled(false); }
    }));
    new Setting(root).setName('同步工具').setClass('s3-bridge-tools')
      .addButton((button) => button.setButtonText('测试连接').onClick(() => this.action('test')))
      .addButton((button) => button.setButtonText('预览变更').onClick(() => this.action('preview')))
      .addButton((button) => button.setButtonText('立即同步').onClick(() => this.action('sync')))
      .addButton((button) => button.setButtonText('查看状态').onClick(() => this.controls.openStatus()));
    head('S3 存储');
    field('Endpoint', 'endpoint', 'S3 服务地址，包含协议。', 'https://s3.example.com');
    field('Region', 'region', '使用服务商要求的签名区域。', 'us-east-1');
    field('Bucket', 'bucket', '填写桶名。', 'my-obsidian-bucket');
    field('远端前缀', 'prefix', '同组设备使用相同前缀。修改地址、桶或前缀后，下次同步将重新合并。');
    field('Access Key ID', 'accessKeyId', '每台设备单独填写。', '', true);
    field('Secret Access Key', 'secretAccessKey', '保存在本机的 S3 Bridge 配置文件中。', '', true);
    field('Session Token', 'sessionToken', '临时凭据使用，可留空。', '', true);
    toggle('路径式寻址', 'forcePathStyle', '启用会把桶名放在请求路径里。');
    toggle('允许 HTTP', 'allowHttp', '仅用于受控测试环境。使用真实凭据时请选 HTTPS。');

    head('同步范围');
    toggle('笔记与附件', 'notes', '仓库内的 Markdown、Canvas、图片和其他普通文件。');
    toggle('其他插件的安装文件', 'pluginInstall', '同一插件的程序和资源整组同步。安装后在每台设备上手动启用。');
    toggle('其他插件的配置', 'pluginData', '同步每个插件的 data.json。文件中的密码或令牌也会上传。');
    toggle('Obsidian 通用设置', 'general', '同步外观、快捷键及支持的核心插件配置。启用状态和工作区布局留在本机。');
    new Setting(root).setName('排除路径').setDesc('每行一条。支持文件夹、*、? 和 **。用 @config 表示 Obsidian 配置目录。')
      .addTextArea((input) => input.setValue(draft.exclusions).setPlaceholder('private/**\n@config/plugins/example/data.json').onChange((value) => set('exclusions', value)));
    new Setting(root).setName('单文件大小上限（MiB）').setDesc('可填写 1 到 256。插件安装中任一文件超限时跳过整个安装。')
      .addText((input) => { input.inputEl.inputMode = 'numeric'; input.setValue(size).onChange((value) => { size = value; mark(); }); });

    head('自动同步');
    toggle('启动时同步', 'startup', 'Obsidian 启动后运行一次，默认关闭。');
    new Setting(root).setName('自动同步间隔（分钟）').setDesc('0 为关闭。可填写 5 到 1440。手机需保持 Obsidian 运行。')
      .addText((input) => { input.inputEl.inputMode = 'numeric'; input.setValue(interval).onChange((value) => { interval = value; mark(); }); });
  }

  private action(mode: RunMode): void {
    if (this.dirty) { new Notice('请先保存设置'); return; }
    void this.controls.run(mode);
  }
}
