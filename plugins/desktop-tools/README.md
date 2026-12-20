# 桌面工具

`@nexus-terminal/desktop-tools` 是无窗口扩展，提供 RDP、VNC 和可选的 Guacamole 网关。依赖连接管理和认证管理。浏览器通过 [desktop](src/browser/desktop-api.ts) 获取模式、校验显示参数和连接画面，原生插件使用[工具 RPC](../../docs/tools-api.md)。应用不持有票据、密码或客户端实例。

`session.open` 必须传入档案版本。浏览器和 RPC 共享档案解析、证书探测、指纹保存和回收逻辑。RPC 的 `clientRequired` 表示仍需浏览器执行协议。RPC 不能查询、撤销或接入浏览器会话。证书信任记录保存在本插件的隔离存储内。

后端通过 Rust SDK 实现 Nexus 原生 ABI，发布包中的入口为 `native/backend.so`。插件直接调用连接管理和凭据管理的公开接口。连接管理的原生 `get` 对桌面返回 `id`、`type`、`revision`、`host`、`port`、`domain` 和 `credentialId`。`revision` 与用户所选档案的 `updatedAt` 对应。探测和接入时只比较上述字段，忽略额外字段和 JSON 属性顺序。VNC 明确设置 `credentialId: null` 时允许无凭据连接。RDP 的 `domain` 为空时从凭据用户名读取域。WebSocket 的网络任务由插件实例统一管理，宿主回调仅在当前请求中使用。

探测完成和转发前也会核对凭据版本。原生客户端完成初次接入后只通过凭据管理的 `get` 核对 ID 和版本，网关建立连接时通过 `resolve` 取得当前登录信息及同一份快照的版本。凭据被替换、删除或原地修改时拒绝旧的待接入请求。待用票据不保存密码。此契约需与连接管理配套构建，正式发布时同步提升依赖版本。

## 部署

- 通过 HTTPS 提供服务。原生模式的客户端需要直接认证，登录用户的会话创建响应会包含当前连接的凭据。该响应禁止缓存，代理和日志不得记录请求体、响应体或 WebSocket 查询参数。
- 使用 Guacamole 模式时，在宿主环境配置 `NEXUS_GUACD_HOST` 和可选的 `NEXUS_GUACD_PORT`，端口默认为 `4822`。凭据仅在服务端传给 guacd。请在可信的隔离网络内运行 guacd，使用支持 `cert-fingerprints` 参数的版本连接 RDP。
- 宿主必须可以直连 RDP 目标以核验证书。插件使用 rustls 与 ring，支持 TLS 1.2 和 TLS 1.3，从 `/etc/ssl/certs/ca-certificates.crt` 读取系统 CA。证书未受系统信任或已变更时，请通过独立渠道核对 SHA-256 指纹，按需仅信任一次或记住此主机和端口的指纹。安装内持久保存的指纹不会包含在桌面连接配置中。

## 会话与资源

插件的 `GET /modes` 返回网关可用性。`POST /sessions` 为 VNC 直接签发票据。RDP 返回 HTTP 202 和 `{ "result": { "kind": "pending", "probeId": "..." } }`，由独立任务探测证书。客户端每 100 毫秒向 `POST /sessions/poll` 提交 `{ "probeId": "..." }`，直到收到 HTTP 201 的证书确认请求或票据。放弃连接时向 `POST /sessions/cancel` 提交相同内容，取消成功返回 HTTP 204。

探测任务绑定当前登录会话与来源，网络超时为 10 秒，15 秒后回收未领取的结果。插件重新核对连接快照和凭据后才会确认指纹或签发票据。一次性票据有效期 30 秒。票据绑定当前登录会话、来源和连接快照。使用 `/desktop` WebSocket 时会重新读取连接，拒绝已修改的记录。签发票据和启动转发前会再次检查请求是否取消、有效期是否已过。每个插件实例的探测任务、确认和待用票据合计最多 64 项，并发探测与并发桌面各最多 16 个。

RDP 先通过 X.224 与 TLS 探测证书。原生转发会核对实际连接的叶证书，逐个转发 CredSSP、TPKT 和 Fast-Path 消息。网关模式通过 guacd 的握手参数限制目标证书。原生连接使用二进制帧，网关使用 UTF-8 文本帧。

网关按 Unicode 字符数解析完整指令。每条连接的业务输出队列最多缓存 4 MiB 或 512 帧，达到上限时暂停读取上游。心跳回复单独保留最新一条，在下一次轮询的完整指令之后发送，不占用业务队列。上游结束后先转发余下数据，再返回关闭码。网关与原生输入队列上限分别为 1 MiB 和 4 MiB。

宿主超过一分钟未轮询时会回收连接。探测任务、待用票据与活动连接全部释放后，插件在下一次定时回调中关闭运行时。停用插件会取消拨号、回收连接并清空票据。网络任务停止后，运行时最多等待 100 毫秒回收线程。已开始的系统 DNS 解析可能继续到系统返回，迟到的结果会被丢弃。插件同时最多执行 16 次域名解析，重新创建运行时仍共用该限额。直接连接 IP 地址无需等待解析。

宿主复用动态库映射前，插件会清空票据和会话，并检查本次加载期间创建的所有运行时，包括空闲时已关闭的运行时。若仍有线程在等待系统 DNS 返回，或无法确认线程已退出，这份映射不再参与轮换。

## 浏览器适配边界

IronRDP、noVNC 和 Guacamole 都由本插件按需加载，协议对象不通过跨插件接口传递。noVNC 1.7.0 的公开能力未标记扩展剪贴板协商结果，`vnc-desktop.ts` 只在适配器内读取文本和通知能力位，避免非 Latin-1 文本被静默替换。升级 noVNC 时还需复验画布定位、触控抬起时的鼠标捕获释放及本地缩放坐标。关窗或切换到其他应用后丢弃尚未返回的本机剪贴板读取结果。

## 本地验证

在插件目录运行以下命令。契约检查使用仓库内的浏览器 Zod 定义，需要 Node.js 和已安装依赖的浏览器工程。

```sh
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
NEXUS_TEST_DESKTOP_CONTRACT=1 cargo test --locked
cargo build --locked --release
```

在仓库根目录运行 `pnpm exec tsx --test plugins/desktop-tools/tests/*.test.mjs`。浏览器和隔离桌面联调见[远程桌面](../remote-desktop/README.md)。
