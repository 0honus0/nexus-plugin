# 认证管理

管理可复用的用户名、密码和 SSH 私钥。浏览器通过 [凭据服务](src/browser/credentials-client-contract.ts) 提供列表和编辑入口。其他应用按编号引用凭据，保存和读取敏感材料由原生后端处理。

管理用户名、密码和 SSH 私钥。通过插件市场安装时会一并安装 SSH 插件，私钥在保存前由它校验。只安装来自受信任来源的原生插件。

浏览器通过 `/credentials` 创建和列出凭据，通过 `/credentials/{id}` 读取元数据、修改或删除。未传入新密码或密钥时保留原有密文。类型变更需要提交完整的新凭据。公开接口、日志和状态主题均不返回秘密材料。

仅连接管理和远程桌面可调用内部 `resolve`。返回的 `username`、`updatedAt` 和认证材料来自同一份凭据快照。SSH 握手完成后，连接管理使用 `get` 复核登录名和更新时间，避免交付已过期的连接。

宿主通过 `crypto.seal` 和 `crypto.open` 加解密秘密材料，密文中记录凭据 ID 和类型。直接迁移数据文件时应同时保留宿主密钥。宿主的密码加密备份包含已安装的凭据库。恢复时在目标主机重新加密，不会替换目标主机密钥。请妥善保管备份文件和密码。

凭据库使用[共享文档库](../../shared/rust/document/README.md)，按 512 KiB 原始字节分块，Base64 编码后逐块保存到备用槽。全部成功后原子切换 `vault` 索引，备份只导出当前槽。单次存储请求上限为 1 MiB，读取时随已验证的分块增长，单库容量取决于可用内存和存储空间。超过 1 MiB 的元数据列表通过分块传输返回相同的 JSON。整份备份的未压缩上限仍为 16 MiB。

连接和代理使用的凭据不可删除。`connections.references` 分别通过 `targets`、`proxies`、`desktops` 传入 SSH 目标、代理、RDP 和 VNC 使用的凭据 ID。代理和远程桌面只能使用密码凭据，引用期间不可更换为私钥。`reserve` 为真时保留新旧引用，为假时使用已提交目录的最终集合。进程异常退出可能保留多余引用，连接插件启动后会主动核对目录，失败时通过宿主定时回调重试。

停用和 SDK 重置都会释放所有未读完的元数据快照，原下载编号随之失效。插件不在调用之间保留解密材料、宿主回调或后台线程。只有确认快照已释放，宿主才可复用这份动态库映射。

## 构建与验证

后端使用 [Rust SDK](../../../host/sdk/rust/README.md) 提供的原生 ABI v1。在插件仓库根目录运行以下命令。构建需要 Rust 1.89 以上版本、Cargo、本机 C 链接器和 Python 3。支持 Linux glibc amd64 与 arm64，运行时需要 libgcc_s。

```sh
cargo fmt --manifest-path plugins/credentials/Cargo.toml --check
cargo clippy --locked --all-targets --manifest-path plugins/credentials/Cargo.toml -- -D warnings
cargo test --locked --manifest-path plugins/credentials/Cargo.toml
bash scripts/package-native.sh http://127.0.0.1:8765 dist/credentials credentials
```

独立脚本生成后端包和测试目录。完整市场包由 `scripts/package-all.sh` 按同一份清单打包浏览器资源和原生库。本地回环集成测试可使用带关联插件的临时目录。

```sh
out=$(mktemp -d)
bash scripts/package-native.sh http://127.0.0.1:8765 "$out"
NEXUS_TEST_CATALOG="$out/catalog.json" go -C ../host test -count=1 -run '^TestNative(Connections|BackupAcrossHosts)$' ./cmd/nexus
```

单测覆盖公开元数据、保存与引用、加解密回调、写入中断、分块和流式读取。跨语言互通用例需要单独的临时测试数据，默认跳过。列表每次读取最多 256 KiB，并发读取时按 96 MiB 总预算接纳额外快照。读完、取消下载或插件停止时释放快照。超过并发预算返回 HTTP 429。
