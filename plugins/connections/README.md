# 连接管理

维护 SSH、RDP 和 VNC 档案、分组和认证引用。先在认证管理中保存需复用的凭据。浏览器通过 [连接服务](src/browser/connections-client-contract.ts) 共享目录和编辑器，其他应用通过授权的依赖作用域访问。

编辑连接时，粘贴含用户名的地址只会在认证目录加载完成且用户名唯一匹配时自动选择凭据。重名时需手动选择，已保存的凭据和本次明确选择的凭据（包括「无」）优先。

新建连接会生成 UUID 作为 `requestId`。同一编辑窗口或提交信号下，未收到成功响应时重试相同内容会复用该 ID。收到成功响应后再新建会生成独立 ID。

管理 SSH、RDP 和 VNC 配置及标签。安装时需要认证管理和 SSH 插件。浏览器通过 `/catalog` 读取配置和标签，通过 `/connections` 新建、`/connections/{id}` 修改或删除、`/tags/{id}` 删除标签。变更后发布 `connections` 修订号，客户端按需重新读取目录。相同标签按 Unicode NFKC 和小写归并。

目录、标签和主机指纹共用一份文档。保存时先按 512 KiB 原始字节分块写入备用槽，完成后原子切换 `catalog` 索引。读取和备份均只选取当前槽。单次存储请求上限为 1 MiB，读取时随已验证的分块增长，单库容量取决于可用内存和存储空间。超过 1 MiB 的公开目录通过分块传输返回相同的 JSON。引用按 SSH 目标、代理和远程桌面三类分别去重，引用写入请求上限为 1 MiB。恢复时从目录重建引用。整份备份的未压缩上限为 16 MiB。

新建连接时，`POST /connections` 可随 `connection` 提交 UUID 格式的 `requestId`。首次成功时使用该 ID 作为连接 ID 并返回 201。连接仍存在时，同一请求返回已有连接和 200，不增加修订号。同一 ID 搭配不同配置会返回 409。修改连接时只接受 `connection`。

保存前通过 `connections.references` 预留新旧引用。确认目录提交后，引用清理失败不会把保存结果改成失败。插件立即重试一次，仍失败时保留预留状态。宿主随后通过 `plugin.tick` 重新读取已提交的目录并同步引用，直至成功。即使用户只停留在凭据页，已删除连接占用的凭据也能在恢复后释放。插件启动时同样会核对一次引用。同步成功后，空闲时的定时回调不读取目录，也不调用凭据插件。RDP 和 VNC 绑定的凭据必须为密码类型，选择私钥会收到 `CREDENTIALS_KEY_TYPE_UNSUPPORTED`。VNC 可不绑定凭据。

SSH 支持直接连接、SOCKS5、HTTP CONNECT 或最多八个顺序跳板。跳板必须是已保存、直连的 SSH 配置。代理认证只能使用密码凭据。配置仅保存凭据引用。RDP 和 VNC 的连接测试只确认目标端口可连接。

内部 `dial` 对调用方保持同步。每一跳通过 `ssh.connect` 取得任务编号，等待期间定期调用 `ssh.connect.poll`，让 SSH 插件能同时处理已连接终端的输入和输出。请求取消、轮询失败或领取结果后，连接管理通过 `ssh.connect.close` 释放任务。新一跳建立成功后接管上一跳，交付前发生错误或取消时，连接管理关闭已取得的连接。

`dial` 成功返回 `handle`、`connectionId`、`name`、`route`、`host`、`port`、`username`、`credentialId`、`credentialUpdatedAt` 和 `fingerprint`。直连的 `route` 为 `null`，其他路由只包含配置和凭据引用。

工作区可随 `dial` 提交 `terminal`，其中 `term` 为终端类型，`cols` 和 `rows` 为初始列数和行数。只有最终目标会在握手任务中打开终端，成功结果额外返回 `shell` 句柄。未提交 `terminal` 时只建立连接。初次连接和重连都会在交付前复核认证时使用的凭据版本和用户名，发生变化时关闭此次连接及其终端，返回 `CONNECTIONS_CREDENTIAL_CHANGED`。

重连时可提交 `expected`，其中必须包含上次的 `host`、`port`、`route`、`username`、`credentialId`、`credentialUpdatedAt` 以及本次的 `manual` 布尔值。建立第一跳前会核对主机和端口，自动重连还核对路由、登录名、凭据 ID 和更新时间。目标或路由变化返回 409 和 `CONNECTIONS_TARGET_CHANGED`，身份变化返回 409 和 `CONNECTIONS_CREDENTIAL_CHANGED`。手动重连允许使用当前路由和凭据，仍需核对目标和主机指纹。

首次连接时应通过可信渠道核对主机指纹。跳板和目标分别记录信任关系，地址或端口变更时清除旧记录。连接测试不会保存临时凭据或目标指纹，只有用户明确选择记住的跳板指纹会在整个测试成功后写入。工作区和文件管理使用后端 `dial` 调用并自行释放返回的 SSH 连接。

停用和 SDK 重置都会释放未读完的目录快照，并让下一次启动重新核对凭据引用。拨号轮询只在当前调用中运行，已交付的连接由使用方负责释放。只有确认快照和同步标志均已重置，宿主才可复用这份动态库映射。

## 构建与验证

后端使用 [Rust SDK](../../../host/sdk/rust/README.md) 和 [共享文档库](../../shared/rust/document/README.md)。构建产物为 `libnexus_connections.so`，打包后以 `native/backend.so` 加载。在插件仓库根目录运行以下命令。

```sh
cargo fmt --manifest-path plugins/connections/Cargo.toml --check
cargo clippy --manifest-path plugins/connections/Cargo.toml --locked --all-targets -- -D warnings
cargo test --manifest-path plugins/connections/Cargo.toml --locked
bash scripts/package-native.sh http://127.0.0.1:8765 dist/connections connections
```

单元测试覆盖档案与标签、引用回滚、跳板和代理、指纹确认与变更、传输释放、流式目录和本地回环端口。宿主集成测试需要完整的工作区依赖，使用临时目录构建，并由测试启动本地服务。

```sh
out=$(mktemp -d)
bash scripts/package-native.sh http://127.0.0.1:8765 "$out"
NEXUS_TEST_CATALOG="$out/catalog.json" go -C ../host test -count=1 -run '^TestNative(Connections|BackupAcrossHosts|WorkspaceConnection|WorkspaceSuspend)$' ./cmd/nexus
```
