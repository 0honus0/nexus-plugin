# 远程桌面

从连接管理选择 RDP 或 VNC 档案。浏览器按需加载 IronRDP 和 noVNC 客户端，使用网关模式时需在服务端配置网关。部署时保持独立的 IronRDP WASM 与 JavaScript 文件位于同一目录。

连接选择页在窗口和全屏下均使用本体的模糊壁纸和主题。连接成功后，远程画面使用独立底色。

选中档案后，浏览器将当时的版本号作为 `expectedUpdatedAt` 随连接请求提交。服务端在读取该档案时核对版本，若有变更则在探测或连接前返回 409；未传版本号的请求仍使用当前档案。等待接入或核对证书时若档案更新，需要重新选择。

已有会话显示建立连接时的名称、协议和实际使用的客户端。编辑连接档案不会切换正在使用的桌面；断开后再次选择连接，才会使用更新后的档案。

RDP 必须关联密码凭据，VNC 可以连接允许无密码访问的服务器。主动连接时缺少必需凭据或已选凭据失效，可在当前窗口补全认证。保存后继续连接一次，取消则返回原列表。Guacamole 模式由独立的 guacd 进程连接目标。网关状态查询最多等待 5 秒，超时或失败时可在连接方式下方重试，原生模式始终可选。

触屏控制栏可在顶部和底部之间切换。双指捏合或张开在本地缩放画面，双指平移滚动远端内容，双指轻点发送右键。在「更多」中选「适应屏幕」恢复原比例，也可切换全屏、打开剪贴板或断开连接。打开键盘后，常用键与特殊键共用一行，可横向滚动。输入期间的临时窗口尺寸不用于更新会话偏好。

窗口关闭或依赖停用时会取消待处理的探测，丢弃迟到的证书或票据。服务端仍按票据有效期回收未使用的票据。

后端通过 Rust SDK 实现 Nexus 原生 ABI，发布包中的入口为 `native/backend.so`。插件直接调用连接管理和凭据管理的公开接口。连接管理的原生 `get` 对桌面返回 `id`、`type`、`revision`、`host`、`port`、`domain` 和 `credentialId`。`revision` 与用户所选档案的 `updatedAt` 对应。探测和接入时只比较上述字段，忽略额外字段和 JSON 属性顺序。VNC 明确设置 `credentialId: null` 时允许无凭据连接。RDP 的 `domain` 为空时从凭据用户名读取域。WebSocket 的网络任务由插件实例统一管理，宿主回调仅在当前请求中使用。

探测完成和转发前也会核对凭据版本。原生客户端完成初次接入后只通过凭据管理的 `get` 核对 ID 和版本，网关建立连接时通过 `resolve` 取得当前登录信息及同一份快照的版本。凭据被替换、删除或原地修改时拒绝旧的待接入请求。待用票据不保存密码。此契约需与连接管理配套构建，正式发布时同步提升依赖版本。

## 部署

- 通过 HTTPS 提供服务。原生模式的客户端需要直接认证，登录用户的会话创建响应会包含当前连接的凭据。该响应禁止缓存，代理和日志不得记录请求体、响应体或 WebSocket 查询参数。
- 使用 Guacamole 模式时，在宿主环境配置 `NEXUS_GUACD_HOST` 和可选的 `NEXUS_GUACD_PORT`，端口默认为 `4822`。凭据仅在服务端传给 guacd。请在可信的隔离网络内运行 guacd，使用支持 `cert-fingerprints` 参数的版本连接 RDP。
- 宿主必须可以直连 RDP 目标以核验证书。插件使用 rustls 与 ring，支持 TLS 1.2 和 TLS 1.3，从 `/etc/ssl/certs/ca-certificates.crt` 读取系统 CA。证书未受系统信任或已变更时，请通过独立渠道核对 SHA-256 指纹，按需仅信任一次或记住此主机和端口的指纹。安装内持久保存的指纹不会包含在桌面连接配置中。

## 会话与资源

插件的 `GET /modes` 返回网关可用性。`POST /sessions` 为 VNC 直接签发票据。RDP 返回 HTTP 202 和 `{ "result": { "kind": "pending", "probeId": "..." } }`，由独立任务探测证书。客户端每 100 毫秒向 `POST /sessions/poll` 提交 `{ "probeId": "..." }`，直到收到 HTTP 201 的证书确认请求或票据。放弃连接时向 `POST /sessions/cancel` 提交相同内容，取消成功返回 HTTP 204。

探测任务绑定当前登录会话与来源，网络超时为 10 秒，15 秒后回收未领取的结果。插件重新核对连接快照和凭据后才会确认指纹或签发票据。一次性票据有效期 30 秒。票据绑定当前登录会话、来源和连接快照。使用 `/desktop` WebSocket 时会重新读取连接，拒绝已修改的记录。签发票据和启动转发前会再次检查请求是否取消、有效期是否已过。每个插件实例的探测任务和待用票据合计最多 64 项，并发探测与并发桌面各最多 16 个。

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

运行 `pnpm --dir ../host build:frontend` 并构建本地插件目录后，在插件仓库根目录，使用 Playwright Chromium 与 OpenSSL 运行浏览器联调。将环境变量指向 `scripts/package-all.sh` 的本地输出文件。

```sh
pnpm exec tsx --test plugins/remote-desktop/tests/*.test.mjs
NEXUS_TEST_CATALOG=/path/to/catalog.json node plugins/remote-desktop/tests/browser.mjs
```

该测试启动独立宿主和回环协议服务，验证市场安装、noVNC 像素显示、Guacamole 握手与 IronRDP 证书确认。回环 VNC 服务核对鼠标点击的按下和抬起、缩放后坐标、方向键及文本剪贴板双向传输。主动断开时分别检查浏览器 WebSocket 和 VNC 连接释放。默认 RDP 测试验证窗口变化后重新测量显示尺寸，并检查 TLS 连接内的首个 CredSSP 消息。也可指定 `NEXUS_TEST_HOST` 使用已构建的宿主。

默认用模拟网关验证握手。若要使用真实 guacd，在仅含回环接口的隔离网络中启动独立 guacd，并在同一网络中运行下列命令。不要接入生产网关。此项验证通过 guacd 连接本地 VNC 夹具，检查相同的键鼠和剪贴板动作。部分 guacd 工作进程会等到自身空闲超时才释放 VNC 连接。

```sh
NEXUS_TEST_GUACD_PORT=4822 NEXUS_TEST_CATALOG=/path/to/catalog.json node plugins/remote-desktop/tests/browser.mjs
```

浏览器测试另在 320 CSS px 宽度下检查缺少认证时仅在原窗口打开编辑器，取消后仍可选择目标。证书弹窗需无横向溢出且单次信任按钮可见。

### 隔离的 RDP 完整会话

Linux 下可在独立网络命名空间运行 FreeRDP 3 服务和 Xvfb。Debian 测试机需安装 `freerdp3-shadow-x11`、`winpr3-utils`、`python3-xlib`、`xvfb`、`xauth`、`iproute2`、OpenSSL 和 Playwright Chromium。先构建带前端的原生宿主和本地插件包，运行时需要创建网络命名空间的权限。

```sh
export NEXUS_TEST_CATALOG="$PWD/dist/native/catalog.json"
export NEXUS_TEST_HOST="$PWD/../host/dist/nexus"
unshare --net --mount --propagation private bash plugins/remote-desktop/tests/rdp-session.sh
```

测试使用独立的临时账户和虚拟显示器，通过 Nexus 市场加载插件，执行证书确认与 NLA 登录。浏览器验证首帧为蓝色，点击和键盘输入使对端窗口依次变绿、变红，最后断开。测试结束后清理临时数据。微软 Windows 桌面、RDP 文件和文本剪贴板、通过 guacd 连接 RDP 仍需另做验证。
