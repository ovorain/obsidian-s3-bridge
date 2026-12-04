# S3 Bridge for Obsidian

Two-way S3 sync for notes, attachments, community plugin installations and settings. Keeps concurrent versions and local recovery backups. Desktop and mobile compatible APIs; actual device acceptance is still pending. This is an independent community project, not an official Obsidian product.

通过 S3 兼容存储在 Obsidian 桌面端和手机之间双向同步笔记、附件，以及选择同步的社区插件和 Obsidian 配置。第一次连接时合并现有文件。两台设备离线修改同一项时会保留冲突版本，并在同步状态中显示副本位置。

从 [GitHub Releases](https://github.com/ovorain/obsidian-s3-bridge/releases/latest) 下载安装包。社区目录尚未完成上架，当前请按下方步骤手动安装。问题反馈请使用 [GitHub Issues](https://github.com/ovorain/obsidian-s3-bridge/issues)。

## Network and privacy

You need an S3-compatible service or a self-hosted S3 server and credentials. The plugin contacts only the S3 endpoint you configure to synchronize the selected vault content; it includes no telemetry, advertisements or self-updater. Your storage provider may charge for storage and requests. S3 credentials stay in this device's plugin data and are excluded from sync. Other plugins' settings may contain secrets and are uploaded when that scope is enabled. End-to-end encryption is not provided; use HTTPS and a trusted storage provider. Do not use symlinks or junctions in the synchronized tree. Source code and bundled dependency notices are included under the MIT license and their respective licenses.

## 安装和首次同步

1. 安装需要 Obsidian 1.6.0 或更高版本。先用两个测试仓库和空的 S3 前缀完成[中文验收清单](docs/ACCEPTANCE.zh-CN.md)。
2. 解压安装包，把整个 `s3-bridge` 文件夹放到测试仓库的配置目录下的 `plugins/`。默认路径是 `<仓库>/.obsidian/plugins/s3-bridge/`。如果仓库使用自定义配置目录，请换成实际目录。确认目录里的 `main.js`、`manifest.json` 和 `styles.css` 没有再套一层目录。
3. 打开 Obsidian 的「设置 → 第三方插件」，启用社区插件并打开 S3 Bridge。手机需借助系统文件管理器或 USB 将安装包里的文件复制进当前仓库，具体路径取决于系统和仓库位置。
4. 在每台设备填写 Endpoint（含 `https://`）、Region、Bucket、Access Key ID 和 Secret Access Key。临时凭据还需填写 Session Token。同组设备应指向相同的 Bucket 和远端前缀。路径式寻址默认开启，按服务商要求修改。点「保存设置」。
5. 依次点「测试连接」和「预览变更」。确认计划后执行「立即同步」。也可用侧栏图标或命令面板。命令面板中的「查看同步状态与恢复路径」适合手机端使用。

S3 访问需要在指定前缀内列出、读取和写入对象的权限（`s3:ListBucket`、`s3:GetObject`、`s3:PutObject`）。测试连接只在该前缀下的 `v1/diagnostics/connection` 写入并读回固定的诊断文本。预览只读取本地与远端。启动时同步和定时同步默认关闭，手机仅在 Obsidian 正在运行、且系统允许时执行。

## 同步内容

| 设置 | 文件范围 |
| --- | --- |
| 笔记与附件（默认开启） | Markdown、Canvas、图片、PDF 等普通仓库文件。非 Markdown 文件在有打开的 Obsidian 文件视图时会暂缓同步。 |
| 其他插件的安装文件 | 同一插件的 `main.js`、`manifest.json`、`styles.css` 及附带资源作为整组处理。安装目录内除根 `data.json` 外的额外数据文件也归这一组。任何成员被排除、不可读、超限，或缺少必要安装文件时，整组跳过。 |
| 其他插件的配置 | 每个其他插件根目录的 `data.json`，与它的安装文件独立同步。文件中的密码或令牌也会随原内容上传。 |
| Obsidian 通用设置 | `app.json`、`appearance.json`、`hotkeys.json`，以及 `backlink`、`bookmarks`、`canvas`、`command-palette`、`daily-notes`、`graph`、`note-composer`、`page-preview`、`properties`、`slash-command`、`templates`、`unique-note` 对应的 `.json` 文件。 |

固定排除 S3 Bridge 自身目录（含凭据和状态）、工作区布局、设备插件启用列表、缓存与临时文件、隐藏目录和文件、版本控制目录、回收站，以及 `s3-bridge-recovery/`。实际 Obsidian 配置目录单独映射成 `@config/`，旧的 `.obsidian` 不会作为普通笔记上传。请勿同步含符号链接或目录联接的路径。Obsidian 的跨平台公共文件接口无法验证所有链接的真实目标，尤其是指向仓库外的链接。

每行一条排除路径。可填 `private` 排除整个目录，`**/*.pdf` 排除所有 PDF，或 `@config/plugins/example/data.json` 排除指定插件配置。`*` 和 `?` 匹配单个路径段里的字符，`**` 匹配零个或多个路径段。匹配忽略大小写，采用 Unicode NFC 规范化。默认单文件上限为 32 MiB，可调至 1–256 MiB。较大的文件或安装包会增加同步时的内存开销。

收到插件安装或配置变更后，按提示重新加载 Obsidian。已同步的社区插件需要在目标设备手动启用。只把可信的设备接入同一前缀，因为这些设备可向该前缀发布以后可能在本机手动运行的安装文件。

## 冲突和故障恢复

- 冲突副本放在 `s3-bridge-recovery/conflicts/`。同步状态会列出主版本、设备和副本路径。需要恢复插件时，先检查整个候选目录，关闭 Obsidian 后再替换对应安装文件。
- 覆盖或删除前的原文件放在 `s3-bridge-recovery/backups/<操作编号>/before/`。插件文件和二进制内容通过校验后才从暂存位置移入目标路径。若本地写入中断，启动恢复会还原未完成的写入。它会将后续编辑和无法确认是否完整的内容另存到同一操作的 `during/`。已验证写入之后发生的编辑会保留在原处。请在删除恢复目录前检查副本。
- 如果状态提示需恢复，关闭正在编辑的相关文件，再执行「立即同步」。如果提示日志或状态损坏，请先保存仓库、插件配置目录和恢复目录的副本，再处理本地状态。预览会等本地中断的写入处理完毕之后再运行。
- 远端保存原始内容和历史版本。首版没有端到端加密，也没有自动垃圾回收。请使用可信的 S3 服务和专用凭据，避免对同步前缀应用会移除仍被引用对象的生命周期规则。

## 从源码构建

开发构建使用 Node.js 22.12 或更新版本及 npm。它们只用于构建和测试。插件运行时通过 Obsidian 的跨平台 API 访问文件和 S3。

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run package
```

`npm run check` 依次运行类型检查、测试和构建。`npm run package` 将安装包和源码包写到 `dist/`。安装文件由 esbuild 打包为单个 `main.js`。构建时检查运行包只引用 `obsidian`，并生成 `dist/esbuild-meta.json`。

自动化测试涵盖多设备合并、并发修改、附件、损坏、恢复，以及文件系统边界。另以临时 Windows 目录和本机 S3 兼容服务进行了签名 HTTP 联调。实际 Obsidian 桌面界面、手机和你的 S3 服务需要用[验收清单](docs/ACCEPTANCE.zh-CN.md)验证。第三方许可证汇总在 `THIRD-PARTY-NOTICES.txt`。
