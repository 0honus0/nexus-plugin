# 通行密钥

在 HTTPS 或受信任的本地环境使用支持 WebAuthn 的浏览器登记、重命名和删除通行密钥。登录页调用浏览器认证器，原生后端负责签发挑战和验证签名。登记和登录应使用相同的站点来源。

在已登录的 Nexus 中打开「通行密钥」即可添加、重命名和移除设备或密码管理器中的通行密钥。当前访问地址至少登记一把密钥后，登录页会提供通行密钥入口。移除登记仅删除 Nexus 的记录，设备上的密钥由设备或密码管理器自行管理。

请使用稳定的 HTTPS 域名。开发时可用 `http://localhost:端口`。WebAuthn 的 RP ID 需要域名，不能直接使用 IP 地址。反向代理部署须通过 `PUBLIC_ORIGIN` 配置浏览器实际访问的来源，保留 Host。协议、主机或端口变更后，需要在新来源重新登记。

## 登录入口

宿主通过 `auth.status` 的 `input.origin` 检查当前访问地址的登记。没有固定 `PUBLIC_ORIGIN` 时，市场用空字符串查询全局登记状态，登录页仍按每次请求的来源过滤。登录页并行查询各插件，最多等待 250 毫秒。若插件正忙，登录页仅保留当前实例已为该地址确认的入口，避免打断正在进行的登录。写入插件存储或停用插件时清空记录。提交登录时，宿主会再次实时校验。

登录和管理操作的每次 HTTP 请求各有 15 秒的等待时间。设备上的确认使用认证器自身的交互时限。

## 实现

- 已登录的管理接口通过宿主获取账户名。每次注册生成独立的单次挑战，和当前登录会话及来源绑定。注册要求认证器支持可发现凭据和用户验证。
- 登录使用宿主授权的 `/auth/options` 与 `/auth/verify`。临时标识由宿主管理，插件只接收其摘要。注册和登录挑战各自最多保留 256 份，3 分钟有效，关闭插件时清理。
- [passkey-auth](https://docs.rs/passkey-auth/0.3.2/passkey_auth/) 校验来源、挑战、RP ID、用户验证与签名。插件核对用户句柄和凭据，检查计数器并持久化后再通知宿主建立会话。认证器的私钥始终保留在设备或密码管理器中。
- 宿主通过插件存储键 `passkeys` 保存 COSE 公钥、认证器信息和 32 字节随机用户句柄。注册时写入认证器的签名计数和克隆警告标志。计数为零也是有效值，记录缺少任一字段时读取失败。临时挑战不写入磁盘。管理列表仅返回 ID、名称、来源和创建时间。认证器名称来自 [随包快照](NOTICE)，仅用于生成默认显示名称。
- 认证器选项同时支持平台认证器和外接设备，要求可发现凭据和用户验证。注册按 ES256、ES384、ES512、RS256、RS384、RS512、PS256、PS384、PS512、EdDSA 的顺序提供算法，优先使用 `none` 证明。库还支持 `packed` 和 `fido-u2f`，没有配置认证器证书根或设备白名单。

停用或重载时，插件清除注册和登录挑战及未完成登记的临时用户句柄。宿主确认重置成功后可复用这份动态库映射，旧挑战无法在新实例完成验证。已登记的通行密钥继续从宿主存储读取。

## 构建与验证

后端使用 [Rust SDK](../../../host/sdk/rust/README.md) 导出原生 ABI v1。运行时需要 glibc 和 libgcc_s。以下命令在插件仓库根目录执行。

```sh
cargo fmt --manifest-path plugins/passkey/Cargo.toml --check
cargo clippy --locked --all-targets --manifest-path plugins/passkey/Cargo.toml -- -D warnings
cargo test --locked --manifest-path plugins/passkey/Cargo.toml
bash scripts/package-native.sh http://127.0.0.1:8765 dist/passkey passkey
```

后端测试使用内存存储、模拟宿主账户和独立的 ES256 测试认证器。用例覆盖挑战有效期、来源和会话绑定、用户句柄和签名校验、注册与排重、重命名、重新加载、登录、计数器写入失败以及删除。单独打包用于检查动态库及压缩包。宿主要求登录插件同时提供前端和后端入口，安装时请使用完整市场包。

宿主集成测试使用可信的本地 [完整发布包](../../scripts/package-all.sh)。请在插件仓库根目录执行，替换目录为实际绝对路径。运行前需要安装浏览器依赖和 Playwright Chromium。

```sh
NEXUS_TEST_PASSKEY_CATALOG=/path/to/catalog.json go -C ../host test -race -count=1 ./cmd/nexus -run '^TestPasskeyLogin$'
```

该测试会构建当前本体前端，在临时目录启动真实 Go 宿主，通过回环仓库安装通行密钥插件。Chromium 会验证账户登录、登记、重命名、注销后的通行密钥登录、删除及入口状态。实体设备仍需单独验证。
