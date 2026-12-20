# 认证管理

管理页通过 `@nexus-terminal/ui` 获取列表样式及键盘焦点管理。由插件市场按清单安装所需扩展。

管理可复用的用户名、密码和 SSH 私钥。浏览器通过 [凭据服务](src/browser/credentials-client-contract.ts) 提供列表和编辑入口。其他应用按编号引用凭据，保存和读取敏感材料由原生后端处理。

凭据列表跟随本体的壁纸和主题。新增和卡片操作使用本体按钮，凭据类型的强调色由插件提供。

管理窗口使用[公共虚拟网格](../ui/README.md#虚拟网格)按可见行渲染卡片，窗口宽度决定每行列数。搜索和类型筛选覆盖完整列表，切换筛选条件会回到首行。详见 [P14](../../docs/decisions/14-virtual-grid.md)。

浏览器服务的列表、选择器和独立创建操作只公开 `id`、`name`、`type`、`username`。修订信息及是否设有私钥口令由认证管理保留。需要同时创建连接和认证的入口使用连接服务的内联创建。

在已绑定的凭据服务上调用 `credentialLabels(items)` 取得重名条目的显示名，调用 `usePrivateKeyUpload(file, signal, draft, report)` 在当前组件管理私钥文件读取。调用 `inlineCredentialInput(type, draft, defaultName)` 组装内联创建输入。草稿由表单持有，服务不公开已保存的机密。

调用方通过 `credentials.picker` 打开一次性选择器，传入视图 `view`、当前编辑操作的 `signal`、允许的认证类型 `types` 和可选的 `currentId`。设置 `createOnly: true` 可直接打开新建表单，连接编辑器在代理和 VNC 新建密码认证时使用。选择或创建后通过 `finish` 返回含 ID 的凭据摘要，取消返回 `undefined`。SSH 支持密码和私钥，代理、RDP 和 VNC 仅显示密码。选择器独立于管理窗口，不修改管理窗口中的搜索或编辑草稿。当名称、用户名和认证类型均相同时，选择器和管理页额外显示编号末八位，末八位仍重复则显示完整编号。管理页的同名条目编辑和删除动作也会按用户名、认证类型区分；搜索不会改变这一标识。删除确认会显示并向无障碍工具说明名称、用户名和认证类型。

通过键盘重试目录读取时，成功后继续从搜索或新增入口操作；失败时回到重试。用户主动移开焦点时不会被抢回。编辑或删除完成而原按钮不再存在时，键盘操作回到搜索或空列表的新增按钮，原筛选保留。

浏览器创建、修改、删除凭据时，每次请求最多等待 15 秒。超时后不会自动重发写入。重新提交前请核对凭据列表。

独立保存和内联暂存只检查字段、类型及大小。原样保存非空私钥和可选口令，不依赖 SSH。保存成功不代表可登录，实际连接或在远程终端测试时由 [SSH 工具](../ssh-tools/README.md) 解析密钥、验证口令。

私钥文件和粘贴文本的上限均为 64 KiB。文件按原始字节数检查，文本按 UTF-8 编码后的字节数检查。连续选取文件时，编辑器只使用最后一次选择的内容。读取期间暂停保存。手动更改私钥文本、关闭编辑器或切换认证方式会丢弃尚未读取完成的结果。

浏览器通过 `/credentials` 创建和列出凭据，通过 `/credentials/{id}` 读取元数据、修改或删除。未传入新密码或密钥时保留原有密文。类型变更需要提交完整的新凭据。浏览器接口、日志和状态主题均不返回秘密材料。

原生 `get({id})` 只返回 `id`、`username` 和毫秒版本 `updatedAt`。声明依赖的原生插件可调用 `resolve({id})`，取得同一快照中的 `username`、`updatedAt`、`type` 和密码或私钥及可选口令。SSH 握手后和桌面接入时，调用方复核身份，避免交付已过期的连接。

密码、私钥和口令按凭据 ID 独立保存。认证管理校验记录中的 ID、类型和材料字段，宿主用安装密钥加密并绑定插件与记录 ID。读取元数据、修改展示名及查询保存回执都无须解密。直接迁移数据目录时请同时保留宿主密钥。密码加密的备份包含已安装的插件数据，恢复时在目标主机重新加密，不会替换目标主机密钥。请妥善保管备份文件和密码。

私有元数据、保存回执及内联暂存标记由[文档存储插件](../document/README.md)分块保存。通过 `storage.commit` 同时切换 `vault` 索引并新增、替换或删除一条机密。需要认证材料时才通过 `secret.get` 读取。备份保留已提交数据、未决操作的机密和可能尚未回收的元数据块，恢复时仅使用已提交的索引。单次存储请求上限为 1 MiB，超过 1 MiB 的元数据列表采用分块传输。整份备份的未压缩上限为 16 MiB。

原生 `references` 接受 `reserve` 布尔值和两组 ID。允许任意认证类型的引用写入 `any`，只允许密码的写入 `password`。同一 ID 适用更严格的要求。类型不符时返回 409、`CREDENTIALS_KEY_TYPE_UNSUPPORTED` 和相关 ID，由调用方解释使用场景。

宿主将 `references.get` 和 `references.set` 绑定到直接调用方。预留时合并该调用方的新旧引用，提交后以最终集合替换。修改和删除前按需通过 `references.list` 核对所有调用方的保护要求。被引用的凭据不可删除，要求密码的凭据不可切换为私钥。引用与插件存储一起备份和恢复。恢复或进程异常退出后，连接管理通过已提交目录及定时回调重新核对引用。

管理窗口修改和删除时，分别向 `PATCH` 和 `DELETE /credentials/{id}` 传入打开表单或确认框时的 `?expectedUpdatedAt=` 时间戳（毫秒）。若另一处先改动，返回 409 `CREDENTIALS_ITEM_CHANGED`，刷新列表但不推进原草稿的版本，也不自动重发；关闭后可查看新版。未传此前置条件的直接请求仍按单次操作处理，引用保护始终生效。

### 独立新建与保存回执

管理页和选择器内的新增表单各自拥有一次创建意图。首次保存通过 `POST /credentials` 发送 `{ credential, requestId, draftId, observedRevision }`。两个 UUID 分别随机标识本次表单和已提交的草稿，修订号取自首次提交前实际读到的凭据目录。用户编辑草稿后重新生成 draftId，关闭后再开则使用新的 requestId。请求号不作为凭据 ID，也不由名称、密码、私钥或其摘要生成。凭据和这三个非秘密字段在同一 vault 索引切换时生效；列表、单项、RPC、日志和状态通知不返回回执字段。备份中的回执随凭据库封装和还原。

创建成功返回 201。回执不确定时不自动重发。用户在同一表单再次保存时先向相同路径 POST **只有** `{ requestId, draftId, observedRevision }` 的查询。若原条目仍未修改且草稿号一致，原样返回 200 元数据，不解封、不重写、不递增修订。只有收到明确的 404 `CREDENTIALS_CREATE_UNSEEN`，才能在这次用户操作中提交带认证内容的请求；查验超时或其他 404 不能作为未写入的证明。已提交请求号再次携带认证内容、有新草稿、原条目已变更或删除时返回 409 `CREDENTIALS_CREATE_CHANGED`，需核对列表后重新打开。已确认删除带回执的条目时，只记一个最近删除的修订水位，不保留逐项记录。已知其他回执仍可核对；无法证明未曾保存、且早于水位的未知旧表单保守拒绝，即使期间删除的是另一条。此保护以当前凭据库为界，主动回滚到早期备份不包含备份后的操作。

直接调用的单次 `POST /credentials { credential }` 与插件服务 `create` 仍然每次独立创建，不根据相同内容推断重试或用户意图。以上表单回执与连接编辑器的内联认证暂存互不相认。

### 连接编辑器的内联认证

连接管理在 `references` 预留中可附带 `inline: {id, revision, credential}`。连接管理保证目标引用全新的操作 UUID。认证管理验证材料与引用，同时写入独立机密和唯一的 `pending_inline` 标记（ID、预期目录修订、认证更新时间）。暂存不发布、不递增公开修订，列表、单项、修改、删除、内部读取和解析均不可见，不能覆盖其他暂存项。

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
NEXUS_TEST_CATALOG="$out/catalog.json" go -C ../host test -count=1 -run '^TestNative(Connections|BackupAcrossHosts)$' ./backend/integration
```

单测覆盖公开元数据、回执、跨调用方引用、机密与索引的原子提交、写入中断和流式读取。宿主集成用例 `TestNativeBackupAcrossHosts` 使用两个临时实例验证跨机恢复、引用保护和重新加密。

列表每次读取最多 256 KiB，并发读取时按 96 MiB 总预算接纳额外快照。读完、取消下载或插件停止时释放快照。超过并发预算返回 HTTP 429。
