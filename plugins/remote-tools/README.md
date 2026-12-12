# Remote Tools

此目录提供远程终端引用的 [服务器状态类型与校验规则](src/shared/remote-tools-types.ts)。Remote Tools 在原生后端运行，无独立浏览器入口。

该插件使用 Rust SDK 构建为原生动态库，通过私有 RPC 调用 SSH 插件。它只接收消费者持有的连接句柄，复用终端与 SFTP 通道。插件不提供公开 HTTP 入口。

## 状态和文件

- `status.poll` 在采样期间返回 202，完成后按浏览器状态协议返回 Linux 系统、CPU、内存、磁盘、网络与负载指标。时间戳以采集完成时为准，超过 3 秒的结果会被丢弃并返回 202。CPU 和网络速率需要两次间隔不超过 10 秒的有效采样。取消订阅时调用 `status.close` 终止采样并清除速率基线。
- 文件管理器通过 `sftp.*` 读取目录、搜索、上传下载和更新文件。目录列表使用 `offset` 分页，按返回条数推进，直到 `truncated` 为假。
- 暂存的首个独占写入、目录创建或符号链接创建设置 `stage: true`。SSH 按连接登记实际创建的 `.nexus-copy-<UUID>` 和 `.nexus-upload-<UUID>`，以及 `transfer.close` 确认复制完成后移交给目标连接的暂存。发布或清理成功后注销。取消和停用期间，`sftp.stage.close` 仅接收 `handle` 和 `path`，只清理该连接已登记的暂存。普通删除仍使用 `sftp.remove`。
- 同机复制和跨服务器直传通过 `transfer.start`、`transfer.poll`、`transfer.close` 跟踪。同机复制复用当前连接运行 `cp -a`。跨机目录优先一次 rsync，普通文件还可用 SCP。跨机直传要求源主机已配置访问目标的 SSH 密钥，并核对当前已确认的目标主机公钥。Nexus 不向源端转交目标登录密码、私钥或 SSH agent。确认复制尚未派发且工具不可用时可回退到 SFTP 中转。执行失败或结果未知时不自动重传。

## 远端归档

- `archive.start` 提交创建或解压请求。创建时选择同一目录下的源项，路径清单可通过 `archive.append` 分批提交，最后一批设 `more: false`。插件按连接句柄和任务 ID 隔离任务。
- 压缩和解压均在目标 SSH 服务器执行，支持 ZIP、tar.gz、tar.bz2。ZIP 密码交给受信任服务器上的压缩工具。加密格式和密码能力取决于远端工具。仅有 SFTP、禁止执行命令或缺少所需工具时返回 `REMOTE_TOOLS_ARCHIVE_TOOL_MISSING`，请在服务器准备好依赖后重新发起。
- 宿主只处理路径、文件元数据和进度。文件内容不回传 Nexus，也不依赖本机临时目录。归档任务没有整包容量、成员数量或总执行时长限制。实际可处理规模受远端磁盘、工具和文件系统能力影响。解压需要远端空间容纳归档快照和待发布内容。
- `archive.poll` 跟踪执行、校验、发布及清理。仅接受普通文件和目录，拒绝路径越界、重名、链接及特殊文件。目标存在时仅允许按明确的覆盖请求替换普通文件。遇到已存在的目录则检查其子项。发布前先完成所有成员和目标检查，缺失的目录可整体改名发布。
- `archive.close` 释放任务或请求取消。已发布的文件可能保留。等待远端命令退出并确认暂存目录清理后才报告完成。断线、取消未确认或清理结果不明时需先在远端核对，禁止自动重放。

## 验证

在该目录运行以下命令。Linux 发布构建生成 `libnexus_remote_tools.so`，插件包将其放在 `native/backend.so`。

```sh
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --release --locked
```

测试通过模拟 SSH 回调验证状态采样、会话隔离、转发参数、大批量路径、多页元数据、进度、链接与重名拦截、冲突和覆盖、缺少工具、密码错误、清理和取消。实际命令由 SSH 插件及宿主集成用例验证。
