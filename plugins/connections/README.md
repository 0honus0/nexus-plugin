# 连接管理

维护 SSH、RDP 和 VNC 档案、分组和认证引用。浏览器通过 [连接服务](src/browser/connections-client-contract.ts) 共享目录和编辑器，其他应用通过授权的依赖作用域访问。

公开的 `catalog.value.connections` 只返回编号、名称、协议、主机、端口、标签、更新时间和 `credentialTarget`。后者是本次应编辑的连接编号。连接管理依次检查目标、代理与跳板，跳板缺少凭据时返回该跳板编号，代理认证失效或跳板不可用时返回目标编号。匿名 VNC 无需补全。凭据列表首次加载完成前，不判定已绑定凭据失效。`null` 表示当前没有已知的补全项，实际认证由连接时的检查决定。

工作区、文件管理和远程桌面可在原窗口按需挂载一次 `ConnectionsClientApi.editor`，传入 `connectionId`、`view` 和本次操作的 `signal`。每个实例独立持有草稿。保存成功后先更新目录，再通过 `finish` 传回更新后的连接摘要。取消或加载失败时传回 `undefined`。调用方在完成后卸载该实例，并自行决定是否继续发起连接。关闭来源窗口会中止等待，不影响其他窗口。

编辑目标主机或代理认证时，钥匙按钮打开凭据插件的选择器。可以按名称或用户名查找，也可新建凭据。仅在明确选择或创建成功时更新对应的凭据 ID，取消保留草稿。跳板按连接顺序编号，可上移或下移。移除标签只影响当前草稿。删除标签需单独确认，会解除所有连接与该标签的关联。

三个入口快速新建直连档案时调用 `connections.create`，新凭据随 `inlineCredential` 选项一起提交。成功返回连接摘要。内联创建回执不确定时，服务报告错误，重新读取目录并返回 `undefined`，调用方结束本次创建、清除秘密，核对目录后再操作。

连接编辑器内联新建认证时只提交一次连接保存请求。先校验跳板、路由和编辑版本，再由认证管理暂存密封材料。普通冲突不会单独创建认证；保存回执不确定时不自动重试，清除草稿中的秘密并提示关闭后重新核对。通过选择器独立新建的认证仍属用户主动创建，不随连接编辑取消而删除。

通过键盘重试首次目录读取时，成功后继续从搜索或新增入口操作，失败时可再次按键重试；主动移开焦点不会被抢回。键盘打开的编辑或删除弹窗关闭后，原触发按钮已移除时，回到搜索或空列表的新增按钮。保留当前查询。

隔离回环浏览器复验（需要配套的原生宿主、临时本地插件目录与 Chromium）：

```sh
NEXUS_TEST_CATALOG=/path/to/catalog.json node --import tsx plugins/connections/tests/catalog-focus-browser.mjs
```

浏览器保存、删除档案或删除标签时，每次请求最多等待 15 秒。超时后不会自动重发写入。重新提交前请核对目录。

新建连接时，粘贴含用户名的地址会在认证目录加载完成后尝试匹配。只有当前协议支持的凭据中恰好一项与用户名一致时，编辑器才会自动关联。已保存的关联、已保存的空关联和本次手动选择的「暂不关联」均优先于自动匹配。未关联认证时，SSH 和 RDP 保存地址里解析出的用户名；已关联时由所选认证决定用户名，VNC 不保存用户名。地址不接受用户名和密码组合。

SSH 可使用密码或私钥。RDP、VNC 和代理只允许绑定密码。切换协议时，编辑器会过滤不适用的凭据，并在创建内联凭据前检查协议与代理认证。新建输入允许省略选填项，HTTP 接口返回的档案必须包含 `credentialId`、`username`、`domain`、`notes` 和 `tags`，无关联时 `credentialId` 为 `null`。

新建连接会生成 UUID 作为 `requestId`。同一编辑窗口或提交信号下，未收到成功响应时重试相同内容会复用该 ID。收到成功响应后再新建会生成独立 ID。

管理 SSH、RDP 和 VNC 配置及标签。安装时需要认证管理和 SSH 插件。浏览器通过 `/catalog` 读取配置和标签，通过 `/connections` 新建、`/connections/{id}` 修改或删除、`/tags/{id}` 删除标签。变更后发布 `connections` 修订号，客户端按需重新读取目录。相同标签按 Unicode NFKC 和小写归并。

目录、标签和主机指纹共用一份文档。由[共享文档库](../../shared/rust/document/README.md)分块写入备用槽并原子切换 `catalog` 索引。单次存储请求上限为 1 MiB，超过 1 MiB 的公开目录通过分块传输返回相同的 JSON。

连接管理把 SSH 目标的凭据引用归入 `any`，代理、RDP 和 VNC 的凭据引用归入 `password`，同一 ID 只保留最严格的要求。引用写入请求上限为 1 MiB。认证管理返回类型不符时，连接管理根据相关 ID 区分代理错误 `CONNECTIONS_PROXY_CREDENTIAL_INVALID` 与桌面错误 `CREDENTIALS_KEY_TYPE_UNSUPPORTED`。

宿主在同一数据库快照中备份连接插件的全部存储行和凭据引用，尚未清理的备用块也会占用归档空间。整份备份的未压缩上限为 16 MiB。恢复时，宿主在同一事务内替换存储行与引用。连接插件启动后根据已提交的目录核对引用，释放备份时可能存在的多余预留。

新建、修改或测试连接时，省略的 `username`、`domain` 和 `notes` 默认为空字符串，`tags` 默认为空数组，`credentialId` 默认为 `null`。已保存的连接和目录响应始终包含这五个字段。`route` 和代理的 `credentialId` 仍可省略。

新建连接时，`POST /connections` 可随 `connection` 提交 UUID 格式的 `requestId`。首次成功时使用该 ID 作为连接 ID 并返回 201。连接仍存在时，同一请求返回已有连接和 200，不增加修订号。同一 ID 搭配不同配置会返回 409。修改时不能使用 `requestId`。编辑器的所有修改都提交打开草稿时的 `expectedUpdatedAt`。版本不一致返回 409 和 `CONNECTIONS_EDIT_CHANGED`，不覆盖对方修改。普通 API 的无条件更新未提供版本时不具备这一保护。

`POST /connections` 和 `PUT /connections/{id}` 支持可选的 `inlineCredential`，结构与认证插件创建时的 `credential` 一致，不能同时指定已有的目标 `credentialId`。此时新建必须提供 `requestId`，修改必须提供 `expectedUpdatedAt`。若新建 ID 已存在，返回 409 让调用方核对，不比较秘密或再次创建。连接存储和响应只有认证引用，材料不写入目录、状态主题或重试缓存。

### 原生单条查询

`get` 只接受 `{id}`，返回 `id`、`type` 和 `revision`。RDP 与 VNC 额外返回 `host`、`port`、`domain` 和可空的 `credentialId`。SSH 通过 `dial` 接入。名称、备注、标签、路由及指纹不在此次查询内。需要显示完整目录的浏览器仍通过 `GET /catalog` 读取。

`revision` 与浏览器档案的 `updatedAt` 相同，只用来判断该条档案是否被替换或修改。目录保存已提交的最高档案修改戳，即使同毫秒删除后用同一 ID 和相同内容重建也会分配新版本。修改其他档案、增加无关返回字段、幂等重试均不改变原档案版本。连接管理与远程桌面使用同一轮契约构建，发布时配套调整最低依赖版本。

### 内联保存的提交与回收

- 宿主串行调度单个原生实例，允许连接管理调用认证管理的 `references`。两者通过文档索引和回执分阶段提交。每次内联保存使用新的服务端 UUID 作为临时认证 ID 和操作号，最多一项未决。只有认证管理校验、密封并明确回执同一操作号后，才把目标引用和私有 `inlineId` 一起写入目录。
- 认证插件收到最终引用集时，若有暂存项会先返回 202 和 `pendingInline`。仅以已提交目录的修订号、`inlineId`、暂存号和真实引用集作答。匹配新一代时发布，仍是上一代且无引用时丢弃，无法确定则保留。首次写入先确认没有遗留操作，再持久化空的上一代。索引缺失、读取失败、操作号或修订不一致时不猜测，不按时间清理。
- 提交后认证尚未确认公开时，相关目录读取、拨号和写入返回 503 `CONNECTIONS_SAVE_PENDING`，避免交付悬空引用。单条无关查询、旧的普通目录及认证已确认公开的目录不因清理受阻而不可读。恢复仅重新核对，不重放保存。立即核对最多两次，随后由宿主 tick 和重启恢复；连续两个 tick 失败后每 16 个 tick 重试一次，前台操作可主动核对。
- 两个插件须同步构建和测试。原生提供方必须确认 `stagedInline`，不支持时拒绝内联请求，不退回独立创建。普通引用预留不增加入参。内部构建不自行改版本，发布时必须同步提升认证管理版本、连接管理版本和清单中的认证最低依赖，并先完成未决操作的核对。

保存前通过 `references` 预留新旧引用。确认目录提交后，普通引用清理失败不会把保存结果改成失败。插件立即重试一次，仍失败时保留预留状态。连接插件随后在宿主的 `plugin.tick` 回调中重新读取已提交的目录并同步引用，直至成功。即使用户只停留在凭据页，已删除连接占用的凭据也能在恢复后释放。插件启动时同样会核对一次引用。同步成功后，空闲时的定时回调不读取目录，也不调用凭据插件。VNC 可不绑定凭据。

SSH 支持直接连接、SOCKS5、HTTP CONNECT 或最多八个顺序跳板。跳板必须是已保存、直连的 SSH 配置。代理认证只能使用密码凭据。配置仅保存凭据引用。主机和代理地址与端口分开提交。表单可自动拆分合法的快捷地址；未解析的内嵌端口（如服务器名后跟 :65536）会被拒绝，IPv6 地址中的冒号不作为端口分隔符。测试和保存时会将带方括号的 IPv6 地址转换为裸地址，例如 `[::1]` 会转换为 `::1`。连接测试只确认目标端口可连接。测试在地址解析前后及每次连接返回时检查取消状态。已开始的系统解析或连接须等待调用返回，系统解析可能超过 5 秒的测试预算。

内部 `dial` 和浏览器的 SSH 连接测试对调用方保持同步。每次 `ssh.connect.poll` 未完成时，通过原生 [`request.resume`](../../../host/docs/native-plugins.md) 让出连接管理的调用槽，其他窗口无需等待握手结束即可读取或修改连接。每实例最多保留 32 个拨号任务，超出时返回 503，不创建额外的 SSH 任务。本轮开发包须配套升级宿主和连接管理；发布时在清单中声明支持该事件的宿主最低版本。

任务不保留目录副本或宿主回调。等待时只通过内部票据续调；已解析的认证材料不留在任务中。多跳测试的临时凭据仅在内存中保留到目标发起拨号或任务结束，不写入目录。每一跳完成后复核目标、跳板和信任记录。相关档案被编辑或删除、或指纹与当前信任冲突时，关闭已取得的资源，不再拨下一跳，也不返回旧连接。仅将确认过的指纹合并到最新目录，保留同期对其他档案、标签和指纹的修改。

若调用方提供 `expectedUpdatedAt`，在用于拨号的同一目录快照内比对所选档案的更新时间，不一致时在打开任何网络连接前返回 409 `CONNECTIONS_TARGET_CHANGED`。未提供时以当前档案为准。目标没有绑定凭据时，插件在连接第一跳前返回 `CONNECTIONS_CREDENTIAL_REQUIRED`。连接测试可单独提交临时凭据。每一跳通过 `ssh.connect` 取得任务编号，等待期间定期调用 `ssh.connect.poll`，让 SSH 插件能同时处理已连接终端的输入和输出。请求取消、轮询失败或领取结果后，连接管理通过 `ssh.connect.close` 释放任务。新一跳建立成功后接管上一跳，交付前发生错误或取消时，连接管理关闭已取得的连接。

`dial` 成功返回 `handle`、`connectionId`、`name`、`origin`、`routeIdentity`、`serverIdentity` 和 `allowDirectTransfer`。来源 `origin` 含 `host`、`port`、`fingerprint` 和不透明的 `binding`。连接管理将来源绑定到档案、登录身份、凭据版本、路径和目标指纹。路由标识反映代理端点与认证引用或有序跳板及其端点与认证引用。服务器标识用于比较同一路径下的主机、端口、指纹及登录用户，忽略名称、标签和备注。调用方仅比较或原样回传这些标识。只有直连允许直传。

工作区可随 `dial` 提交 `terminal`，其中 `term` 为终端类型，`cols` 和 `rows` 为初始列数和行数。只有最终目标会在握手任务中打开终端，成功结果额外返回 `shell` 句柄。未提交 `terminal` 时只建立连接。初次连接和重连都会在交付前复核认证时使用的凭据版本和用户名，发生变化时关闭此次连接及其终端，返回 `CONNECTIONS_CREDENTIAL_CHANGED`。

重连时将上次 `origin` 加上布尔字段 `manual`，以 `expectedOrigin` 提交。建立第一跳前核对主机和端口，自动重连还会核对整个来源绑定。工作区自动重连同时提交上次的 `routeIdentity` 作为 `expectedRoute`。目标或路由变化返回 409 和 `CONNECTIONS_TARGET_CHANGED`，身份变化返回 409 和 `CONNECTIONS_CREDENTIAL_CHANGED`。仅提交来源绑定时，无法区分路径和身份变更，统一报告目标变化。手动重连允许使用当前路由和凭据，仍需核对目标和主机指纹。

原生拨号失败详情保留 `code` 和 `stage`，并明确提供 `source`（`ssh`、`credentials` 或 `connections`）及 `reason`（`credential`、`hostKey`、`transient`、`cancelled` 或 `failure`）。调用方可据此选择修复、确认或重试。无法识别的 SSH 失败返回 `CONNECTIONS_DIAL_FAILED`。浏览器测试接口保持原有结果结构。

首次连接时应通过可信渠道核对主机指纹。跳板和目标分别记录信任关系，地址或端口变更时清除旧记录。连接测试不会保存临时凭据或目标指纹，只有用户明确选择记住的跳板指纹会在整个测试成功后写入。工作区和文件管理使用后端 `dial` 调用并自行释放返回的 SSH 连接。

停用和 SDK 重置都会释放未读完的目录快照，并让下一次启动重新核对凭据引用。挂起的拨号任务随请求取消、暂停或停用而回收。已交付的连接由使用方负责释放。只有确认快照和同步标志均已重置，宿主才可复用这份动态库映射。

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
NEXUS_TEST_CATALOG="$out/catalog.json" go -C ../host test -count=1 -run '^TestNative(Connections|ConnectionHandshakeLifecycle|BackupAcrossHosts|WorkspaceConnection|WorkspaceSuspend)$' ./tests/host
```
