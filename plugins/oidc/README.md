# OpenID Connect

在设置中填写身份提供方信息，并根据界面显示的回调地址配置客户端。浏览器使用独立窗口验证绑定或发起登录，需允许本站打开弹窗。授权回调的状态校验由原生后端完成。

浏览器读取或清除配置时，每次请求最多等待 30 秒。清除超时后不会自动重发删除请求。重新打开窗口可核对当前配置。

Nexus 管理员可以绑定一个 OpenID Connect 身份。安装包含网页入口和当前平台 Rust 动态库的完整市场包。首次绑定需要先用密码登录。

## 配置

1. 在身份提供方登记回调地址。例如 Nexus 的访问地址为 `https://nexus.example`，对应的回调地址为 `https://nexus.example/login/oidc/callback`。经 HTTPS 反向代理部署时，将宿主的 `PUBLIC_ORIGIN` 设为浏览器访问的源。
2. 在桌面打开 OIDC，填写签发方地址或该地址的 `/.well-known/openid-configuration` 发现文档、客户端 ID 和认证方式。签发方地址不能包含查询参数或片段（包括末尾的 `?`、`#`）。客户端密钥按 UTF-8 计算，最长 4096 字节。支持 `client_secret_basic`、`client_secret_post` 和公开客户端 `none`。
3. 点击验证并保存，在独立窗口完成身份提供方的授权。插件从验证通过的 ID Token 读取绑定主体。授权码采用 PKCE S256，绑定和登录均限时五分钟，回调与发起请求的浏览器和当前配置关联。
4. 退出 Nexus 后可在绑定时的访问地址用同一身份登录。更换域名、协议或端口后，请通过密码登录，在身份提供方更新回调地址，并在 Nexus 重新验证和保存绑定。停用插件会隐藏登录入口并清除未完成的授权。启用后可继续使用已保存的绑定。清除配置会解除绑定。

签发方应提供标准 OIDC 发现文档、公钥集和授权码流程。签发方、授权端点、令牌端点和公钥集均须使用 HTTPS。只有 Nexus 自身的回环地址可使用 HTTP 进行本地调试。插件通过 `ureq` 和 `rustls` 使用系统信任的 CA。私有 CA 可通过宿主进程的 `SSL_CERT_FILE` 指定 PEM 证书包。插件向签发方发出的请求禁止跟随重定向，每次发现或令牌交换共用十秒的请求时限，单次响应上限为 1 MiB。

## 并发修改

首次配置前版本为 0，已保存记录必须含有效版本号。读取不写入存储，每次成功写入绑定或清除时递增。设置窗口以 `GET /configuration` 获取不含密钥的十进制字符串版本。绑定开始、绑定回调和清除配置均携带所见的 `expectedRevision` 查询参数。另一窗口完成了保存或清除后，旧操作返回 `409 OIDC_CONFIGURATION_CHANGED`，重新读取当前配置，不自动重发修改、复用旧确认框或重新提交旧密钥。清除后只留版本号，重启和重新绑定不会复用先前的版本。版本号只用于并发检查，不替代登录会话或授权回调验证。

缺少版本参数的绑定或清除请求会在修改前被拒绝。浏览器和原生后端需要一起打包更新。

## 登录入口

浏览器贡献通过宿主注入的 `action.http.json` 调用 `start` 和 `finish`。登录请求由 SDK 限定在当前登录方式的同源目录内。宿主管理登录操作和实例的取消信号，插件管理授权状态、弹窗和回调。取消会结束等待并关闭消息通道。登录弹窗跳转后仍可独立完成回调，以便发起页已刷新时恢复登录。绑定弹窗只能将与本次状态一致的回调交还设置页。回调消息和 HTTP 错误只接受明确声明的失败代码。

登录发起时，插件把随机 `state` 同时作为响应顶层的 `challengeId`。浏览器插件回跳时同时提交 `state` 和 `challengeId`。宿主用后者选择本次登录的浏览器挑战，插件核验前者和会话摘要。并行标签页互不覆盖。账户绑定仍使用插件自己的流程。宿主和 OIDC 插件须同步更新。

插件通过清单和 SDK 注册 `login.status` 和 `login.handle`。宿主通过 `login.status` 的 `origin` 检查绑定是否匹配当前访问地址。若未设置固定的 `PUBLIC_ORIGIN`，市场用空字符串查询全局配置状态，登录页仍按每次请求的来源判断。登录页并行查询各插件，最多等待 250 毫秒。若插件正忙，登录页仅保留当前实例已为该地址确认的入口，避免打断正在进行的登录。写入插件存储或停用插件时清空记录。提交登录时，宿主会再次实时校验。

## 数据与校验

后端使用 `openidconnect` 校验签名、签发方、受众、有效期和随机数。额外校验签发时间、授权方、多受众场景和可选的访问令牌哈希。签发方信息缓存十五分钟，签名校验失败时允许重新获取公钥集。日常登录仅接受已绑定的主体。

客户端密钥通过 `storage.commit` 与绑定配置同时提交，单独保存到 `secret`，只在交换授权码时按需读取。切换到公开客户端或清除绑定时同步删除密钥。签发方和客户端 ID 不变时可保留原密钥。配置和密钥自动进入加密备份，恢复时本体使用目标机密钥重新加密。令牌和临时授权信息不写入插件数据库。

停用或重载会释放未完成的授权、签发方缓存和 HTTP 连接池，已持久化的绑定保持不变。宿主只在重置成功后复用该动态库映射。若 HTTP 客户端在等待响应时报告超时，插件无法确认底层 DNS 线程是否已退出，本次映射将停止复用。

## 构建与验证

后端使用 [Rust SDK](../../../host/sdk/rust/README.md) 的原生 ABI v1。构建需要 Rust 1.89 或更高版本、Cargo 和本机 C 编译器。Linux glibc 构建产物为 `libnexus_oidc.so`，运行时需提供系统 CA 和 libgcc_s。在插件仓库根目录运行以下命令。

```sh
cargo fmt --manifest-path plugins/oidc/Cargo.toml --check
cargo clippy --locked --all-targets --manifest-path plugins/oidc/Cargo.toml -- -D warnings
cargo test --locked --manifest-path plugins/oidc/Cargo.toml
```

使用 `scripts/package-all.sh` 构建完整市场包后，将下方路径换成本机生成的目录索引。集成测试仅使用临时宿主、独立本地 CA、回环 HTTPS 签发方与本地插件包。

```sh
NEXUS_TEST_CATALOG=/path/to/catalog.json go -C ../host test -race -run '^TestNativeOIDC$' -count=1 ./backend/integration
```

安装前端依赖和 Playwright Chromium 后，同时设置 `NEXUS_TEST_OIDC_BROWSER=1` 可验证浏览器弹窗绑定和登录。
