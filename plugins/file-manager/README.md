# 文件管理器

通过连接管理选择已保存的 SSH 档案，浏览目录、传输、预览和编辑文件。[窗口服务](src/browser/file-manager-api.ts) 也供终端中的文件面板使用。构建时会复制 PDF.js 的本地字体、字符映射、解码器和 Worker。部署时保留整个浏览器目录。

## 复制与移动

复制和剪切只记录选中路径及源会话，粘贴时才开始传输。同机重命名和移动优先使用服务器的改名操作。同机复制优先在远端执行 `cp -a`。缺少远端能力时才回退到 SFTP 中转。

## 跨服务器发送

在文件菜单选择「发送到服务器」，勾选目标并设置共用目录或独立目录。传输中心按目标显示任务状态及传输方式。

- 自动模式优先使用 rsync 直传，目录可整棵传输，普通文件还会尝试 SCP。也可指定优先使用 rsync 或 SCP。
- 直传需要源服务器已配置到目标服务器的免交互 SSH 公钥认证，并具备相应工具。Nexus 不向源服务器复制目标服务器的密码或私钥。
- 若目标经代理或跳板，或传输开始前确认直传条件不满足，自动和指定直传均可改用 SFTP 中转。已开始直传后失败或结果未知时，请先核对文件，系统不会自动重传。
- 需要由 Nexus 在两个连接之间传输文件时，选择 SFTP。

## 压缩与解压

ZIP 压缩需要 zip 和 unzip，解压需要 unzip。tar.gz 和 tar.bz2 需要 GNU tar 及对应的 gzip 或 bzip2。解压还需要 GNU cp。缺少工具时根据提示在服务器手动安装后重试，插件不会自动安装。

## 目录与预览

开启多选或已选中多个文件时，右键或长按其他文件仍操作当前选中项。多选模式下未选中任何文件时，批量操作不可用。

文本、Markdown、CSV 和 TSV 文件的预览和编辑上限为 16 MiB。读取时核对声明长度和实际接收的字节数，预览上限不影响文件传输。

目录列表按已收到的条目数量递增 `offset`，服务端返回 `truncated: false` 后才更新本地列表。批量操作、目录上传及打包下载按实际选择提交，路径和文件名仍需符合远端文件系统约束。

传输中心以 WebSocket 同步任务，收到首批快照后继续合并后续任务。路径清单过大时，任务的 `pathCount` 给出完整选择数量，`paths` 仅用于摘要。缺少完整路径的 ZIP 下载需重新选择文件，避免只重试其中一部分。

在本体和浏览器工程安装依赖并生成浏览器 SDK 后，从插件仓库根目录运行文件管理器测试。

```sh
pnpm exec tsx --test plugins/file-manager/tests/*.test.mjs
```

文件管理器使用 [Rust SDK](../../../host/sdk/rust/README.md) 导出 C ABI v1。连接管理插件负责打开已保存的 SSH 连接并校验目标机和跳板机指纹。文件操作通过远程工具插件调用 SSH、SFTP 和远端归档工具。浏览器只获得文件会话 ID、连接名称和服务器标识，内部连接句柄留在后端。未确认的主机指纹交给浏览器确认。

## 构建和测试

在插件仓库根目录执行。需要 Linux glibc amd64 或 arm64、本机 C 链接器、Rust 1.89 以上版本、Cargo 和 Python 3。运行时需要 libgcc_s.so.1。完整插件仓库还需要 Node.js 和 pnpm，宿主集成测试另需 Go 和 CGO。

```sh
cargo test --locked --manifest-path plugins/file-manager/Cargo.toml
cargo clippy --locked --all-targets --manifest-path plugins/file-manager/Cargo.toml -- -D warnings
cargo test --manifest-path ../host/sdk/rust/Cargo.toml
bash scripts/package-all.sh http://127.0.0.1:8765 "$PWD/dist/catalog"
NEXUS_TEST_CATALOG="$PWD/dist/catalog/catalog.json" go -C ../host test -count=1 -run '^TestNative(FileManager|SFTP)$' ./cmd/nexus
```

集成测试使用临时宿主和本地测试服务。手动安装时可用 `python3 -m http.server 8765 --bind 127.0.0.1 --directory dist/catalog` 托管构建产物，在同机宿主市场添加 `http://127.0.0.1:8765/catalog.json`，按依赖计划安装。容器内的宿主需要使用可访问的仓库地址。插件与宿主共享进程权限，仅安装可信来源。

单独执行 `bash scripts/package-native.sh http://127.0.0.1:8765 dist/file-manager file-manager` 只打包 Rust 动态库和清单，生成独立测试目录。此包不含浏览器入口，测试需要另行提供依赖插件。

## 接口与状态

请求通过宿主认证，路径相对于文件管理器插件入口。浏览器类型定义见 [shared](src/shared)。

| 方法              | 路径                                                                                           | 功能                                                        |
| ----------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| GET、PUT          | `/preferences`                                                                                 | 读取或设置删除确认偏好，默认开启                            |
| GET、POST         | `/favorites`                                                                                   | 列出或新增收藏                                              |
| PUT、DELETE       | `/favorites/{id}`                                                                              | 修改或删除收藏，分别在正文或查询参数传入 version            |
| POST              | `/favorites/{id}/use`                                                                          | 更新最后使用时间                                            |
| GET、POST、DELETE | `/path-history`                                                                                | 读取、置顶或移除历史路径                                    |
| GET、POST、DELETE | `/sessions`、`/sessions/{id}`                                                                  | 列出、打开或关闭当前登录会话的文件连接                      |
| GET               | `/sessions/{id}/directory`、`files/resolve`、`files/search`                                    | 列目录、解析路径、按名称查找                                |
| POST              | 会话下的 `files`、`files/permissions`、`files/remove`                                          | 新建、改名、删除或修改权限                                  |
| GET、HEAD、PUT    | 会话下的 `file`                                                                                | 单文件下载、单段 Range、上传、校验原文件 SHA-256 后保存编辑 |
| POST              | 会话下的 `files/upload-tree/preview`、`files/upload-tree`                                      | 检查目录树冲突，按 manifest 顺序接收 multipart 文件         |
| POST、HEAD、GET   | 会话下的 `files/download-archive`、`files/download-archive/{ticket}`                           | 申请 60 秒有效的一次性票据，查看响应头或流式下载 ZIP        |
| POST              | 会话下的 `files/transfer`、`files/send`、`files/compress`、`files/extract`                     | 受理复制、移动、发送、压缩或解压任务                        |
| POST              | `/transfers/cancel`、`/transfers/{id}/cancel`、`/transfers/{id}/skip`、`/transfers/{id}/retry` | 批量或单项取消、跳过上传冲突、重试允许重放的任务            |
| DELETE            | `/transfers/history`                                                                           | 移除当前登录会话已结束的任务                                |
| WebSocket         | `/file-session?sessionId=…`、`/transfers`                                                      | 持有文件会话、订阅传输状态快照及增量更新                    |

偏好、收藏、路径历史通过宿主按插件 ID 隔离的 SQLite 存储保存。单次写请求含键名最多 1 MiB。收藏版本从 1 开始，修改或删除时若记录已移除或版本过期，返回 409 和 `WORKSPACE_CONFLICT`。任务和连接仅保存在内存中。新建文件会话须在 10 秒内绑定 WebSocket，异常断开后可在 120 秒内重新绑定。正常关闭立即释放连接。插件停止时关闭持有的连接并清空内存状态。

停用时，`plugin.stop` 取消传输、关闭文件会话，释放下载票据和订阅，并断开 JSON 和 ZIP 编码队列，等待编码线程退出。宿主执行 `shutdown` 后，`reset` 不再调用宿主。若停用未完成、无法确认会话关闭结果、编码线程异常退出或无法独占状态表，则拒绝复用这份动态库。复用后新实例从空会话和空任务列表开始。

## 传输方式

文件管理器优先调用服务器的文件系统操作和已有工具，负责冲突检查、进度、取消、校验和结果提交。复制或剪切时，剪贴板只记录源会话、路径和操作类型。粘贴或拖动时才提交任务。

| 操作               | 服务器执行方式                                                                                                                                                                |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 重命名、同机移动   | SFTP 的 rename 直接修改远端路径。目录无需遍历。同名目录合并时，只展开已有目录，缺少的子树整体改名。若服务器明确拒绝改名且确认源项未变化、目标仍不存在，改用先复制再校验删除。 |
| 同机复制           | 在现有 SSH 连接上执行一次 `cp -a`，保留链接和目录权限。                                                                                                                       |
| 跨服务器复制或移动 | 自动模式优先 rsync，目录整棵传输，普通文件还可使用 SCP。指定 SCP 传目录时，逐项处理并保留符号链接。合并已有目录时按需展开，保留原有内容和冲突规则。                           |
| SFTP 中转          | 显式选择 `sftp`，或远端能力不满足且确认尚未派发复制时，文件数据才经 Nexus 分块中转。                                                                                          |

`method` 接受 `auto`、`rsync`、`scp`、`sftp`。目录复制不预扫描文件大小。普通文件直传按暂存大小显示进度，目录 rsync 在工具支持时读取 `--info=progress2` 的字节数。目录 cp 和不提供进度的 rsync 只更新任务状态和完成项数。取消会请求终止远端命令并清理暂存，结果不明时保留源文件并提示核对。

跨服务器直传要求源服务器能使用自身已配置的非交互式 SSH 公钥认证访问目标。文件管理器仅向远程工具传递已建立的连接句柄和必要的文件参数。不会把目标服务器的密码或私钥发送给源服务器。跨服务器传输的目标使用代理或跳板时直接走 SFTP。自动模式和指定优先方式下，只有在确认直传尚未派发且条件不满足时才回退 SFTP。已派发后失败、取消或结果不明均不自动改用其他方法重传。传输中心的 `method` 表示实际方法，`fallback` 表示已回退中转。

- 流式文件按最多 256 KiB 分块。多文件下载逐项写入 ZIP，采用 Stored 模式。取消请求或停用插件时，先确认直传任务已交回暂存路径，再通过 `sftp.stage.close` 清理当前连接持有的暂存。已不存在的暂存视为清理完成。中止上传后若清理失败，插件在下次定时回调或会话关闭时再尝试一次。远端断开或宿主异常退出可能留下暂存文件。
- 上传和复制使用目标目录下的独立暂存路径。SFTP 首块独占创建，续写时核对当前文件长度和写入偏移。整目录移动需要复制时，先按页记录源项，逐项核对暂存结果后整目录改名。删除前再次核对源和目标元数据，从子项开始非递归移除源文件。元数据检查无法提供原子快照。目录上传和多文件操作可能部分成功，取消或失败时不回滚已提交的文件。
- 远端归档由远程工具插件执行。文件管理器分批提交路径，定时读取进度。缺少工具返回 `REMOTE_TOOLS_ARCHIVE_TOOL_MISSING`，待手动安装后重试。压缩密码仅随当前任务传给远程工具，历史记录不含密码。
- 取消归档后，若 `archive.close` 返回 `pending`，传输任务保持 `canceling`，后端用原任务 ID 定时查询关闭结果。此时停止提交路径和发布文件。清理确认后，`closed` 对应 `canceled`，`partial` 对应 `canceled` 且保留已处理的条目数 `completedItems`，已发布的文件不会回滚。若发布已全部完成且清理成功，任务为 `completed`。断线或无法确认清理结果时标记 `unknown`，请先核对远端文件。
- 同一实例串行处理事件。长任务让出宿主调用后，后续定时回调继续推进。定时回调被取消后，本轮不再推进下一项任务，待恢复后继续处理队列。HTTP 上传期间可通过中止请求取消，其他操作及状态通知可能延后。

## 大目录和任务记录

读取目录时从 `offset=0` 开始，接收 `path`、`entries` 和 `truncated`。当 `truncated` 为真时，使用已接收的条目数作为下一次偏移。递归复制按页展开目录，不按文件数量拒绝批量操作。超过宿主内联容量的 JSON 仍使用 `application/json`，由宿主和插件分块传递。

`files/send` 的 202 响应只确认受理，大批次仅附首批任务。以 `/transfers` 的 `snapshot` 为起点，随后按任务 ID 合并 `changed` 事件。多目标执行计划共享同一份路径清单。清单过大时以 `pathCount` 标明完整选择数量，`paths` 仅提供摘要。ZIP 下载缺少完整清单时请重新选择文件。任务、连接和暂存进度不跨进程重启恢复。文件会话和传输订阅均已断开的用户，已结束的任务记录在 10 分钟后回收。下载流和 JSON 响应流闲置 120 秒后回收。
