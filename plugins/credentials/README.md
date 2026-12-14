# 认证管理

管理可复用的用户名、密码和 SSH 私钥。浏览器通过 [凭据服务](src/browser/credentials-client-contract.ts) 提供列表和编辑入口。其他应用按编号引用凭据，保存和读取敏感材料由原生后端处理。

连接编辑器通过 `credentials.picker` 打开一次性选择器，传入视图 `view`、当前编辑操作的 `signal`、允许的认证类型 `types` 和可选的 `currentId`。选择或创建后通过 `finish` 返回含 ID 的凭据摘要，取消返回 `undefined`。SSH 支持密码和私钥，代理、RDP 和 VNC 仅显示密码。选择器独立于管理窗口，不修改管理窗口中的搜索或编辑草稿。当名称、用户名和认证类型均相同时，选择器和管理页额外显示编号末八位，末八位仍重复则显示完整编号。管理页的同名条目编辑和删除动作也会按用户名、认证类型区分；搜索不会改变这一标识。删除确认会显示并向无障碍工具说明名称、用户名和认证类型。

通过键盘重试目录读取时，成功后继续从搜索或新增入口操作；失败时回到重试。用户主动移开焦点时不会被抢回。编辑或删除完成而原按钮不再存在时，键盘操作回到搜索或空列表的新增按钮，原筛选保留。

浏览器创建、修改、删除凭据时，每次请求最多等待 15 秒。超时后不会自动重发写入。重新提交前请核对凭据列表。

通过插件市场安装时会一并安装 SSH 插件，私钥在保存前由它校验。只安装来自受信任来源的原生插件。

私钥文件和粘贴文本的上限均为 64 KiB。文件按原始字节数检查，文本按 UTF-8 编码后的字节数检查。连续选取文件时，编辑器只使用最后一次选择的内容。关闭编辑器或切换认证方式会丢弃尚未读取完成的结果。

浏览器通过 `/credentials` 创建和列出凭据，通过 `/credentials/{id}` 读取元数据、修改或删除。未传入新密码或密钥时保留原有密文。类型变更需要提交完整的新凭据。公开接口、日志和状态主题均不返回秘密材料。

仅连接管理和远程桌面可调用内部 `resolve`。返回的 `username`、`updatedAt` 和认证材料来自同一份凭据快照。SSH 握手完成后，连接管理使用 `get` 复核登录名和更新时间，避免交付已过期的连接。

宿主通过 `crypto.seal` 和 `crypto.open` 加解密秘密材料，密文中记录凭据 ID 和类型。直接迁移数据文件时应同时保留宿主密钥。宿主的密码加密备份包含已安装的凭据库。恢复时在目标主机重新加密，不会替换目标主机密钥。请妥善保管备份文件和密码。

凭据库使用[共享文档库](../../shared/rust/document/README.md)，按 512 KiB 原始字节分块，Base64 编码后逐块保存到备用槽。全部成功后原子切换 `vault` 索引，备份只导出当前槽。单次存储请求上限为 1 MiB，读取时随已验证的分块增长，单库容量取决于可用内存和存储空间。超过 1 MiB 的元数据列表通过分块传输返回相同的 JSON。整份备份的未压缩上限仍为 16 MiB。

SSH 目标、代理和远程桌面正在引用的凭据不可删除。`connections.references` 分别通过 `targets`、`proxies`、`desktops` 传入 SSH 目标、代理、RDP 和 VNC 使用的凭据 ID。代理和远程桌面只能使用密码凭据，引用期间不可更换为私钥。`reserve` 为真时保留新旧引用，为假时使用已提交目录的最终集合。宿主会将凭据引用与插件数据一起备份并在同一事务中恢复。进程异常退出或备份时尚在预留阶段都可能留下多余引用，连接插件启动后会主动核对目录，失败时通过宿主定时回调重试。

管理窗口修改和删除时，分别向 `PATCH` 和 `DELETE /credentials/{id}` 传入打开表单或确认框时的 `?expectedUpdatedAt=` 时间戳（毫秒）。若另一处先改动，返回 409 `CREDENTIALS_ITEM_CHANGED`，刷新列表但不推进原草稿的版本，也不自动重发；关闭后可查看新版。未传此前置条件的直接请求仍按单次操作处理，引用保护始终生效。

### 独立新建与保存回执

管理页和选择器内的新增表单各自拥有一次创建意图。首次保存通过 `POST /credentials` 发送 `{ credential, requestId, draftId, observedRevision }`。两个 UUID 分别随机标识本次表单和已提交的草稿，修订号取自首次提交前实际读到的凭据目录。用户编辑草稿后重新生成 draftId，关闭后再开则使用新的 requestId。请求号不作为凭据 ID，也不由名称、密码、私钥或其摘要生成。凭据和这三个非秘密字段在同一 vault 索引切换时生效；列表、单项、RPC、日志和状态通知不返回回执字段。备份中的回执随凭据库封装和还原。

创建成功返回 201。回执不确定时不自动重发。用户在同一表单再次保存时先向相同路径 POST **只有** `{ requestId, draftId, observedRevision }` 的查询。若原条目仍未修改且草稿号一致，原样返回 200 元数据，不解封、不重写、不递增修订。只有收到明确的 404 `CREDENTIALS_CREATE_UNSEEN`，才能在这次用户操作中提交带认证内容的请求；查验超时或其他 404 不能作为未写入的证明。已提交请求号再次携带认证内容、有新草稿、原条目已变更或删除时返回 409 `CREDENTIALS_CREATE_CHANGED`，需核对列表后重新打开。已确认删除带回执的条目时，只记一个最近删除的修订水位，不保留逐项记录。已知其他回执仍可核对；无法证明未曾保存、且早于水位的未知旧表单保守拒绝，即使期间删除的是另一条。此保护以当前凭据库为界，主动回滚到早期备份不包含备份后的操作。

直接调用的单次 `POST /credentials { credential }` 与插件服务 `create` 仍然每次独立创建，不根据相同内容推断重试或用户意图。以上表单回执与连接编辑器的内联认证暂存互不相认。

### 连接编辑器的内联认证

连接管理在授权的 `connections.references` 预留中可附带 `inline: {id, revision, credential}`。ID 为操作 UUID，必须全新且作为 SSH 或桌面目标引用。认证管理验证材料与所有引用，按正常密封格式写入 `items`，另存唯一的 `pending_inline`（ID、预期目录修订、认证更新时间）。这样备份仍可重封装密文。暂存不发布、不递增公开修订，列表、单项、修改、删除、内部读取和解析均不可见，不能覆盖其他暂存项。

收到最终引用集时，如有暂存先返回 202 和 `pendingInline`，等连接管理附上已提交的 `snapshot: {pendingId, revision, inlineId}`。版本、操作号与引用一致才转正；只有确认为上一代、同一未修改的临时项未被引用，且宿主成功替换预留引用集后，才可丢弃该项。已公开、被修改、已引用或结果不确定的项目不能因此删除。两插件须同步构建，发布依赖与恢复策略见[连接管理](../connections/README.md)。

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

单测覆盖公开元数据、保存与引用、加解密回调、写入中断、分块和流式读取。宿主集成用例 `TestNativeBackupAcrossHosts` 使用两个临时实例验证跨机恢复、引用保护和重新加密。

列表每次读取最多 256 KiB，并发读取时按 96 MiB 总预算接纳额外快照。读完、取消下载或插件停止时释放快照。超过并发预算返回 HTTP 429。
