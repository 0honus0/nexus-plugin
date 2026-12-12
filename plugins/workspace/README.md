# 远程终端

打开已保存的 SSH 档案后，可同时操作终端、文件面板、服务器状态和快捷指令。xterm.js 在浏览器显示终端，通过 WebSocket 与原生后端管理的会话交互。文件面板使用文件管理器提供的窗口服务。

已接入的终端意外掉线后，浏览器在 120 秒保留期内退避重试，服务端优先续接原终端。会话上限为 64 个，已标记的会话最多保留最近 100 MiB 原始输出，历史查看按 256 KiB 分页。

`@nexus-terminal/workspace` 通过连接、凭据、SSH、远程工具和文件管理器插件提供终端工作区。原生后端采用 Rust，通过 [Nexus SDK](../../../host/sdk/rust/README.md) 在 Linux glibc 宿主中加载。浏览器端使用 xterm。宿主依赖、HTTP 和 WebSocket 协议见 [插件清单](package.json) 与 [浏览器契约](src/shared/workspace-types.ts)。

## 会话与挂起

以 `/api/plugins/%40nexus-terminal%2Fworkspace` 为前缀。首次连接先通过连接插件确认主机指纹，已有指纹变更时需再次确认。终端和状态只在已登录的宿主会话中可用。

- `GET /sessions` 列出当前会话，`POST /sessions` 创建会话或给出待确认的指纹。单个插件实例最多 64 个会话，包括等待首次接入、异常断开保留和挂起记录。已满时拒绝新建，续接已有会话不额外占位。`sessions` 状态主题发布会话变化。
- `/terminal?sessionId=…` 首帧为文本快照，之后使用 UTF-8 二进制帧。文本控制消息包括输入、窗口尺寸、代次和延迟。过时代次的输入会被丢弃。`/status?sessionId=…` 每三秒获取一次在线状态。
- `PATCH /sessions/{id}/mark` 标记保留输出，`POST /sessions/{id}/release` 根据标记关闭或挂起。`POST /sessions/{id}/suspend` 直接挂起。`attachmentId` 可防止旧窗口释放刚被其他窗口接管的会话。新会话等待首次接入最多 10 秒。已接入的 WebSocket 异常断开后保留原终端 120 秒，超时后未标记的会话会被关闭，已标记的会话转为挂起。主动关闭直接按标记处理。挂起后用 `resume=1` 接回仍在运行的终端。
- `GET /sessions/{id}/history?logId=…` 返回最多 256 KiB 的一页纯文本，使用 `before` 取更早内容。相同查询参数下 `/history/export` 下载该时刻保留的原始输出。每个已标记会话按实际写入分块保留最近 100 MiB，超过后从最旧的完整字符开始淘汰。导出期间新输出不改变快照，取消标记后只保留实时回放所需的尾段，正在下载的快照保留到读完或取消。工作区所有并行下载合计最多 32 项、128 MiB。通过 `PATCH` 或 `DELETE /sessions/{id}/suspended` 管理保留记录。
- `POST /sessions/{id}/reconnect` 为已断开的 SSH 重新建立连接并打开新 Shell。已退出的进程无法恢复。宿主重启或插件停用后，内存中的终端、挂起记录及其输出都会释放。

停用时，`plugin.stop` 逐个关闭状态订阅和 SSH 会话，并释放所有下载快照。即使某次关闭失败，也会继续清理其他会话。宿主排空调用并执行 `shutdown` 后，`reset` 不再调用宿主。若仍有会话、无法确认关闭结果或无法独占状态表，则拒绝复用这份动态库。复用后首次状态发布从空会话表开始。

新建或重连时，工作区通过 `http.handle` 把一次 `connections.dial` 交给宿主。`terminal` 字段指定终端类型和行列数，首次使用 80 列、24 行。等待拨号、分配 PTY 和启动 Shell 期间，工作区可以继续处理其他终端的输入、输出和关闭请求。宿主通过 `http.resume` 将 SSH 连接和 Shell 句柄一起送回同一插件实例。新会话在接收结果时再次检查容量，成功接收后才占用会话名额。重连过程中如果窗口尺寸发生变化，工作区会在接收时按最新尺寸调整一次 PTY。

重连始终核对主机和端口。自动重连还会核对路由、用户名、凭据 ID 和凭据更新时间。工作区在收到结果时复核会话、当前窗口的 `attachmentId`、终端代次和重连请求序号，拒绝已关闭、已被新窗口接回或已有更新重连请求的旧结果。未能送达的成功结果由宿主调用 `ssh.close` 释放，送达后由工作区负责释放已取消或失效的结果。

终端快照使用最近 128 KiB 输出，保留 UTF-8 和控制序列边界，并恢复截断前记录的常用 DEC 模式，包括备用屏幕、鼠标、光标和括号粘贴。长时间离线或多次缩放后，跨越截断点的屏幕内容和样式可能无法完整恢复。

## 终端目录

`GET /sessions/{id}/terminal-directory` 获取最近确认的工作目录，`POST` 发送目录切换请求。支持 OSC 7 与 OSC 133。在首次输入前识别到支持括号粘贴的常规交互提示符时，工作区会尝试为本次 Bash 或 Zsh 会话注册目录提示符回调。该回调不修改配置文件。识别不到提示符或用户已开始输入时，不会追加设置指令。

切换目录前检查已确认的提示符、绝对路径和远端目录类型。响应表示切换请求已写入 Shell，实际目录以下一次提示符报告为准。自定义提示符、前台程序和不支持集成的 Shell 可能无法同步目录。

## 命令与外观

`/catalog` 管理快捷命令、标签、变量、使用次数、终端主题和显示偏好。`/appearance` 管理背景，支持 20 个内置预设、最多 50 个自建 HTML 预设（每个最多 256 KiB），以及 PNG、GIF、JPEG 或 WebP 图片（最多 5 MiB）。保存这些设置时会核对版本。

## 工作区布局

路径为 `/api/plugins/%40nexus-terminal%2Fworkspace/layouts/{profile}`。宽度小于 700 CSS 像素时前端选择 `compact`，其余选择 `wide`。宿主按插件标识隔离存储，两个分档分别保存至 `layouts.compact` 和 `layouts.wide`。

- `GET` 返回 `200` 和 `{"layout":null}` 或 `{"layout":布局对象}`。
- `PUT` 接收完整的第 4 版布局对象并替换当前分档。成功返回 `204`，响应体为空。
- 非法分档、面板重复、活动组缺失、节点深度超过 8 或缩放值越界时返回 `400`。写入前丢弃浮动窗口和组件参数等临时字段。读取已有数据时再次校验。

最小可写布局如下。

```json
{
	"version": 4,
	"locked": true,
	"dock": {
		"grid": {
			"root": { "type": "branch", "data": [] },
			"width": 640,
			"height": 480,
			"orientation": "HORIZONTAL"
		},
		"panels": {}
	}
}
```

## 构建和验证

工作区后端需要 Linux amd64 或 arm64、glibc、Rust 1.89 以上和系统链接器。独立运行 Rust 测试不需要启动宿主。以下命令从插件仓库根目录执行。

```sh
(
    cd plugins/workspace
    cargo fmt --check
    cargo clippy --locked --all-targets -- -D warnings
    cargo test --locked
    cargo build --locked --release
)
pnpm exec tsx --test plugins/workspace/tests/session-retention.test.mjs
```

发布构建生成 `libnexus_workspace.so`。统一打包时将它放在插件内的 `native/backend.so`。以下命令在临时目录中构建工作区及依赖插件，再通过宿主和本机回环 SSH 端点验证连接、状态、挂起和续接。需要 Bash、Python 3 及宿主的 Go 工具链。

```sh
catalog_dir="$(mktemp -d)"
scripts/package-native.sh https://example.org/plugins "$catalog_dir"
NEXUS_TEST_CATALOG="$catalog_dir/catalog.json" go -C ../host test -count=1 -run TestNativeWorkspace ./cmd/nexus
```

包含浏览器资源的完整打包使用 `scripts/package-all.sh`，另需 Node.js 和 pnpm。将示例网址替换为实际托管目录。
