# SSH 工具

此目录提供远程终端引用的 [服务器状态类型与校验规则](src/shared/ssh-tools-types.ts)。SSH 工具在原生后端运行，无独立浏览器入口。

该插件使用 Rust SDK 构建为一个原生动态库。[内部协议模块](src/backend/protocol/README.md) 负责握手、主机指纹校验、通道和 SFTP，与工具层共用实例和停用流程。终端和文件管理器通过它按档案建立 SSH 连接，随后通过工具会话复用通道。插件不提供公开 HTTP 入口。

SSH 工具的发布构建优先优化传输速度。检测到 AES 和 GCM 硬件加速时，在 russh 默认的前两个加密选项中优先协商 AES-256-GCM。对端不支持时仍可协商 ChaCha20-Poly1305 等默认选项。其他机器保留库的默认顺序。主机指纹、用户认证和传输完整性校验不变。上传文件内容没有额外加密层。

SSH 通道接收窗口为 4 MiB。SFTP 按句柄最多保留 64 个待确认写请求和 32 个按序预读请求。写包上限 32 KiB，读包由 russh-sftp 先探测再按服务端限制处理，最多 256 KiB。并发请求复用 SSH 会话，不需要同等数量的线程。

## 会话与任务

[工具 RPC](../../docs/tools-api.md) 使用 `sessionId` 标识本插件拥有的连接。通过 `session.state` 查询，通过 `session.close` 回收。测试使用 `connection.test`，成功后工具自动关闭连接。等待主机确认时可用 `session.confirm` 提交一次性决定，或由已有指纹的应用在建连时显式限定目标及跳板指纹。服务端最多保留 128 个有效期 90 秒的确认请求。

`shell.open` 接收 `sessionId`、`term`、`cols` 和 `rows`，返回当前会话内的 `shell`。后续输入、轮询、调整尺寸和关闭分别使用 `shell.input`、`shell.poll`、`shell.resize` 和 `shell.close`，同时提交会话和 Shell 编号。终端输入的 `data` 使用 Base64。所有编号在实例停用后失效。

## 按档案建立 SSH 连接

`session.open` 接受已保存的 `connectionId` 和可选的 `expectedUpdatedAt`。从连接管理的 `ssh.route` 读取路由。版本不符或目标未绑定凭据时，在第一跳前停止。每跳通过认证管理的 `resolve` 读取材料，再调用内部协议模块发起握手。不接收临时密码或私钥。

首次连接需核对指纹。通过 `hostKeyFingerprint` 传入目标指纹，通过 `jumpHostFingerprints` 传入按 ID 索引的跳板指纹。目标默认记住，测试时显式传入 `rememberTarget`。跳板仅记住 `rememberJumpHosts` 指定的项。每一跳完成后通过 `ssh.trust` 复核路由，整条链登录成功后才合并用户选定的指纹。

每个实例最多保留 32 个在途任务。等待握手结果时通过 `request.resume` 让出调用槽。等待期间只保留路由元数据与句柄。下一跳接管上一跳，任务失败、取消或停用时关闭未交付的句柄和连接任务。交付后由调用方负责关闭。

`session.open` 成功返回 `sessionId`、`connectionId`、`name`、`origin`、`routeIdentity`、`serverIdentity` 和 `allowDirectTransfer`。来源 `origin` 含 `host`、`port`、`fingerprint` 和不透明的 `binding`。SSH 工具将来源绑定到档案、登录身份、凭据版本、路径和目标指纹。路由标识反映代理端点与认证引用或有序跳板及其端点与认证引用。服务器标识用于比较同一路径下的主机、端口、指纹及登录用户，忽略名称、标签和备注。调用方仅比较或原样回传这些标识。只有直连允许直传。

工作区可随 `session.open` 提交 `terminal`，其中 `term` 为终端类型，`cols` 和 `rows` 为初始列数和行数。只有最终目标会在握手任务中打开终端，成功结果额外返回 `shell` 句柄。未提交 `terminal` 时只建立连接。初次连接和重连都会在交付前复核认证时使用的凭据版本和用户名，发生变化时关闭此次连接及其终端，返回 `CONNECTIONS_CREDENTIAL_CHANGED`。

重连时将上次 `origin` 加上布尔字段 `manual`，以 `expectedOrigin` 提交。建立第一跳前核对主机和端口，自动重连还会核对整个来源绑定。工作区自动重连同时提交上次的 `routeIdentity` 作为 `expectedRoute`。目标或路由变化返回 409 和 `CONNECTIONS_TARGET_CHANGED`，身份变化返回 409 和 `CONNECTIONS_CREDENTIAL_CHANGED`。仅提交来源绑定时，无法区分路径和身份变更，统一报告目标变化。手动重连允许使用当前路由和凭据，仍需核对目标和主机指纹。

原生拨号失败详情保留 `code` 和 `stage`，并明确提供 `source`（`ssh`、`credentials` 或 `connections`）及 `reason`（`credential`、`hostKey`、`transient`、`cancelled` 或 `failure`）。调用方可据此选择修复、确认或重试。无法识别的 SSH 失败返回 `CONNECTIONS_DIAL_FAILED`。

## 状态和文件

- `status.read` 在采样期间返回 202，完成后按浏览器状态协议返回 Linux 系统、CPU、内存、磁盘、网络与负载指标。时间戳以采集完成时为准，超过 3 秒的结果会被丢弃并返回 202。CPU 和网络速率需要两次间隔不超过 10 秒的有效采样。内存和交换区的可用量缺失时不推算用量和百分比；旧内核未提供 MemAvailable 时，仅在 MemFree、Buffers、Cached 三项齐全时回退。缺失内存总量不影响其余有效指标，交换区总量为 0 时不显示占用率。取消订阅时调用 `status.close` 终止采样并清除速率基线。
- 文件管理器通过 `file.*` 读取目录、搜索、上传下载和更新文件。目录列表和解压检查使用独立的 `cursor` 分页，按返回条数推进 `offset`，直到 `truncated` 为假。中断时以 `file.list.close` 释放未读条目。
- `file.stage.write` 接受 sessionId、path、offset、length 和布尔值 sha256，正文由 SDK 二进制 RPC 移交。每次操作复用一个 SFTP 文件句柄，按序消费并流水线写入。只允许当前连接独占创建的暂存，拒绝与在途范围重叠。202 返回 operationId，使用同一会话的 `operation.poll` 读取已确认字节数 written。最终响应含 written。仅 sha256 为 true 时返回 SHA-256 十六进制摘要 digest。进度保守扣除最多 64 个 32 KiB 的在途包，完成时等待所有确认。可用 `operation.close` 取消单笔，或用 `file.stage.close` 终止该暂存的全部写入并清理。写入未确认时拒绝发布。
- `file.read` 和 `file.write` 的正文使用二进制 RPC 块。读取参数为 path、offset、length 和可选 cursor，响应元数据为 length 和 eof。连续读取使用同一 cursor 和相邻偏移，读完或中断时调用 `file.read.close` 传 sessionId、cursor。无游标的单次读取在返回前关闭句柄。
- 通过 `file.stage.path` 请求目标目录下的复制或上传候选路径。首个独占写入、目录创建或符号链接创建设置 `stage: true`。SSH 按连接登记实际创建的暂存，以及 `operation.close` 确认复制完成后移交给目标连接的暂存。发布或清理成功后注销。取消和停用期间，`file.stage.close` 仅接收 `sessionId` 和 `path`，只清理该连接已登记的暂存。普通删除仍使用 `file.remove`。
- 同机复制和跨服务器直传通过 `transfer.start`、`operation.poll`、`operation.close` 跟踪。同机复制复用当前连接运行 `cp -a`。跨机目录优先一次 rsync，普通文件还可用 SCP。跨机直传要求源主机已配置访问目标的 SSH 密钥，并核对当前已确认的目标主机公钥。Nexus 不向源端转交目标登录密码、私钥或 SSH agent。确认复制尚未派发且工具不可用时可回退到 SFTP 中转。执行失败或结果未知时不自动重传。

## 远端归档

- `archive.start` 提交创建或解压请求。创建时选择同一目录下的源项，路径清单可通过 `archive.append` 分批提交，最后一批设 `more: false`。插件按会话和任务 ID 隔离任务。
- 压缩和解压均在目标 SSH 服务器执行，支持 ZIP、tar.gz、tar.bz2。ZIP 密码交给受信任服务器上的压缩工具。加密格式和密码能力取决于远端工具。仅有 SFTP、禁止执行命令或缺少所需工具时返回 `SSH_TOOLS_ARCHIVE_TOOL_MISSING`，请在服务器准备好依赖后重新发起。
- 宿主只处理路径、文件元数据和进度。文件内容不回传 Nexus，也不依赖本机临时目录。归档任务没有整包容量、成员数量或总执行时长限制。实际可处理规模受远端磁盘、工具和文件系统能力影响。解压需要远端空间容纳归档快照和待发布内容。
- `operation.poll` 跟踪执行、校验、发布及清理。校验内部协议模块返回的 `job` 与受理时相同、`stage` 位于规范化的目标目录下、`artifact` 直接位于该暂存目录内，并经 SFTP 核对类型。仅接受普通文件和目录，拒绝路径越界、重名、链接及特殊文件。目标存在时仅允许按明确的覆盖请求替换普通文件。遇到已存在的目录则检查其子项。发布前先完成所有成员和目标检查，缺失的目录可整体改名发布。
- `operation.close` 释放任务或请求取消。以原连接和任务号通知协议模块清理，即使就绪响应丢失或格式错误，也不会根据路径清理其他任务。已发布的文件可能保留。等待远端命令退出并确认暂存目录清理后才报告完成。断线、取消未确认或清理结果不明时需先在远端核对，禁止自动重放。

SSH 归档和采样失败由 SSH 工具映射到对应的业务错误。SFTP 和直传保留 SSH 公开错误供文件管理器处理。校验目标时，仅收到 404 且明确为 `SSH_FILE_NOT_FOUND` 才视为目标不存在。

SSH 受理采样后，插件按会话记录待领取的任务。轮询响应丢失、轮询被取消或 SSH 连接已断开但仍有待领取的采样时，立即请求取消采样。停用时关闭尚未领取的采样，清空速率基线并请求关闭剩余归档任务。归档任务移除时，若 SSH 仍未确认清理完成，宿主不再复用这份动态库映射。文件发布结果未知但清理已确认时，任务仍报告结果未知，可正常复用映射。停用时先关闭目标会话，再关闭其跳板。工具清理与协议回收共享 4 秒，线程退出最多等待 2 秒，合计最多等待 5 秒。重置时确认运行时已退出，清理超时的映射退出轮换。

## 验证

在该目录运行以下命令。Linux 发布构建生成 `libnexus_ssh_tools.so`，插件包将其放在 `native/backend.so`。

```sh
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --release --locked
```

工具层测试通过模拟协议操作验证状态采样、会话隔离、转发参数、大批量路径、多页元数据、进度、链接与重名拦截、冲突和覆盖、缺少工具、密码错误、清理和取消。协议测试使用回环 SSH 服务和临时密钥，覆盖握手、指纹、代理、跳板、PTY、通道取消和运行时回收。SFTP 和归档测试按需使用本机工具。宿主集成夹具位于 `backend/integration/testdata/ssh/`。生产宿主无需安装 OpenSSH 客户端或动态链接 libssh。
