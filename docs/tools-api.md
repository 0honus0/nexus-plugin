# 远程工具 API

接口边界见 [P08](decisions/08-tools.md) 和 [P09](decisions/09-ssh-protocol.md)。方法相对于工具包命名，示例中的 Agent 仅说明未来接入方式。

## 命名和边界

包名按可复用的能力取名。应用的标题、Agent 的工具名和插件的安装标识分开维护。以下包名省略 `@nexus-terminal/`。

| 包                                            | 展示名                         | 职责和调用方                                                                                     |
| --------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------ |
| `ssh-tools`                                   | SSH 工具                       | 按档案拨号，管理 SSH 握手、跳板、身份核对、终端、状态、SFTP、传输和归档。                        |
| `desktop-tools`                               | 桌面工具                       | RDP 和 VNC 共用一个包，内部保留两个协议适配器。Guacamole 是连接模式，按现有网关配置提供。        |
| `workspace`、`file-manager`、`remote-desktop` | 远程终端、文件管理器、远程桌面 | 负责窗口、交互、展示、用户确认和视图偏好。工具插件无需反向依赖应用。                             |
| 未来的 Agent 接入插件                         | 待定                           | 将可用能力转换成面向模型的工具描述，管理任务、交互确认和返回内容。通过与应用相同的插件接口调用。 |

保留 `workspace` 的安装标识和 “Remote Terminal” 展示名。将其改名为 `remote-terminal` 会影响布局、插件数据、依赖和备份，和工具层拆分可以分别决定。

## 依赖和调用路径

- 终端后端、文件管理器后端、Agent 后端 → `ssh-tools` 的 RPC。工具在同一实例内调用私有 Rust 模块 `protocol`。应用仅持有工具签发的会话、终端和操作编号。
- 桌面前端 → `desktop-tools` 的浏览器服务 → 该工具插件自己的 HTTP 和 WebSocket。前端服务用 `ctx.provide` 注册，应用用 `ctx.use` 绑定。工具插件的 HTTP 处理和后端 RPC 使用同一份会话逻辑。持续画面、输入和剪贴板走专用通道，避免按帧调用 JSON RPC。
- Agent 后端 → `desktop-tools` 的 RPC。RDP 证书检查、票据和连接回收由桌面工具管理。原生浏览器模式仍需客户端执行协议，签发票据不代表远程画面已就绪。
- 两个工具插件通过连接管理读取档案，通过认证管理取得凭据。连接管理继续维护 SSH 信任记录。RDP 证书信任随连接实现归桌面工具。应用仍可用连接、认证插件的公开接口选择或编辑档案。
- 本体负责现有的登录校验、SDK、实例与调用生命周期。每个调用方按清单声明直接依赖，不增加本体工具名单、业务路由、Agent 专用权限表或中转插件。

## RPC 契约

沿用 `host.rpc().call(包名, 方法, 输入)` 和现有 `{status, body}`。方法名在包内唯一。方法的输入、输出和错误由提供者维护，跨包只依赖公开契约。两套工具遵循相同的会话语义，各自持有资源，不共享实现对象。

| 方法               | 主要输入                                          | 返回和约束                                                                                                                                |
| ------------------ | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `capabilities.get` | 可选 `connectionId`                               | 返回当前实现支持的能力、协议、模式及限制。仅报告可用性，不拨号，也不承诺目标一定接受。                                                    |
| `session.open`     | `connectionId`、`expectedUpdatedAt`、可选协议参数 | 读取并复核已保存的档案。SSH 可附带终端尺寸，桌面传 `mode`、`display`。返回就绪、等待、待确认或需要浏览器的结果。                          |
| `session.confirm`  | `challengeId`、`decision`                         | 决定为 `once`、`remember` 或 `reject`。确认绑定目标、版本、跳板或证书指纹，短时有效且只能领取一次。重新核验后继续，下一跳可再次要求确认。 |
| `session.state`    | `sessionId`                                       | SSH 返回 state、protocol 和 capabilities，桌面 RPC 返回 clientRequired 或会话失效错误。                                                   |
| `session.close`    | `sessionId`                                       | 幂等关闭所属任务、通道和连接。                                                                                                            |
| `operation.poll`   | `operationId`                                     | 查询耗时操作的状态、进度或分块结果。                                                                                                      |
| `operation.close`  | `operationId`                                     | 取消进行中的操作、释放结果。关闭不保证已提交的远端写入已撤销。                                                                            |

就绪返回 200 和 `{kind:"ready",sessionId,capabilities}`。等待返回 202 和 `{kind:"pending",operationId}`。需确认返回 200 和 `{kind:"confirmation",challengeId,reason,target,fingerprint,previousFingerprint,expiresAt}`。后两者都不能当作已连接。证书、主机或凭据版本变化时原确认失效。密码、私钥、协议句柄不进入通用会话结果。

小操作直接返回结果。内部短等待沿用 SDK 的 `request.resume`，只有需要跨请求管理的长任务才对调用方暴露 `operationId`。错误沿用 4xx / 5xx 和稳定的 `code`，补充可选 `stage`、`outcome`。结果不明的写入、传输和输入不能自动重放。清理方法统一以 `.close` 结尾，适配宿主取消和停用期间的清理规则。

## 能力分组

| 提供者   | 公开方法                                                                                             | 语义                                                                                                                       |
| -------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| SSH 工具 | `connection.test`                                                                                    | 与建连共用拨号及信任流程。结束即释放连接，无须打开终端窗口。                                                               |
| SSH 工具 | `status.read`                                                                                        | 按会话取得结构化状态。终端周期采样和 Agent 单次读取使用同一接口。                                                          |
| SSH 工具 | `shell.open`、`shell.input`、`shell.poll`、`shell.resize`、`shell.close`                             | 有状态 PTY。输出含终端控制序列，不能用提示符推断命令退出码。                                                               |
| SSH 工具 | `file.list`、`file.stat`、`file.read`、`file.read.close`、`file.write`、`file.rename`、`file.remove` | 面向文件操作，内部使用 SFTP。列表分页，内容走二进制 RPC，读取游标归会话。写入指定覆盖条件，保留暂存和原子提交语义。        |
| SSH 工具 | `file.stage.write`                                                                                   | 移交正文流，按 offset 和 length 并行写入所属暂存，使用同一会话的 `operation.poll` 和 `operation.close`。最终结果自动释放。 |
| SSH 工具 | `transfer.start`、`archive.start`                                                                    | 传输和归档共用任务查询与关闭。直传资格由工具层依据实际路由判断。                                                           |
| 桌面工具 | `capabilities.get`、`session.open`、`session.confirm`、`session.state`、`session.close`              | 共用控制接口。每种协议按实际支持情况报告证书、剪贴板、缩放等能力。                                                         |

未来若需要 Agent 独立执行非交互任务，再设计有退出码、输出上限和取消语义的执行接口。当前 SSH RPC 只有交互终端和专用任务。桌面画面目前由 IronRDP 或 noVNC 在浏览器中解码。无浏览器时要支持截图或输入，需要有实际执行这些操作的客户端或网关适配器。能力不可用时不向 Agent 宣告。

## 调用与资源释放

- 直接依赖声明在包的 `nexus.dependsOn`。浏览器通过 `ctx.use({ desktop: ['@nexus-terminal/desktop-tools', 'desktop'] }, ...)` 获取[浏览器服务](../plugins/desktop-tools/src/browser/desktop-api.ts)。调用者提供取消信号和画面容器。关闭窗口或依赖停用时中止信号。
- 确认有效期 90 秒，`expiresAt` 为 Unix 毫秒。选择 `reject` 返回 `kind: rejected`。SSH 仅在整条路由成功后提交永久信任。桌面重新探测证书并检查档案及凭据版本。原生桌面需要 `mode: native`，网关需要 `mode: guacamole`。显示参数示例为 `{"width":1280,"height":720,"dpi":96}`。
- SSH 测试成功后返回 `kind: tested`，没有待关闭的会话。常规操作传 `sessionId`，Shell 操作另传 `shell`。传输目标由 `targetSessionId` 指定。归档追加路径用 `archive.append`，携带 `operationId`、`paths` 和 `more`。详情见 [SSH 工具](../plugins/ssh-tools/README.md)。
- 202 表示等待，应使用响应中的 `operationId` 继续查询。状态采样和桌面探测在领取结果后自动结束。传输与归档在完成或取消时都要调用 `operation.close`，关闭返回 pending 时继续调用关闭，禁止重新发起写入。实例停用或会话关闭后丢弃其引用。

## 最小调用示例

下面展示用户已经信任目标主机时的 RPC 消息。示例只列出相关返回字段。档案选择由调用方完成，工具层只接收档案 ID 和预期版本，底层地址和认证材料从提供方重新读取。

```json
[
	{
		"method": "session.open",
		"input": { "connectionId": "9cbee16d-c172-4656-8983-96a428d8926f", "expectedUpdatedAt": 1797724800000 },
		"response": {
			"status": 200,
			"body": { "kind": "ready", "sessionId": "s-example", "capabilities": ["status.read"] }
		}
	},
	{
		"method": "status.read",
		"input": { "sessionId": "s-example" },
		"response": { "status": 200, "body": { "timestamp": 1797724810000, "memPercent": 32.5 } }
	},
	{
		"method": "session.close",
		"input": { "sessionId": "s-example" },
		"response": { "status": 200, "body": {} }
	}
]
```

状态字段复用已有的 `ServerStatusSchema`。首次采样可能没有可计算速率的基线，缺失值不补零。状态等普通读取直接返回业务结果，`kind` 只用于有多种成功分支的操作。

桌面建连用同名方法和相同的档案参数，另传 `mode` 和 `display`。原生客户端需要接管时返回 `{kind:"clientRequired",sessionId,protocol,expiresAt}`。RPC 会话有效期为 30 秒，仅用于检查接入条件。登录浏览器通过 `desktop.connect` 独立建连，浏览器票据和 RPC 会话不能互换。无客户端的调用方应在打开前检查能力，收到此分支时关闭会话并说明缺少客户端。

## 同一份能力怎样被两端使用

例如读取一台已保存服务器的状态。终端已有会话时直接使用第 2 步。Agent 可以只向模型展示一个 `ssh_get_status(connectionId)` 工具，由接入插件管理临时会话。

1. 调用 `ssh-tools/session.open`，提交档案 ID 和读取时的版本。如需核对指纹，把确认请求交给用户。Agent 不自行选择永久信任。
2. 调用 `ssh-tools/status.read`，传入刚取得的 `sessionId`。提供者返回相同的 CPU、内存、磁盘等结构化字段。终端绘制图表，Agent 按任务需要摘取字段。
3. 使用方在结束时调用 `session.close`。终端随窗口生命周期管理，Agent 在任务结束、失败或取消时释放临时会话。

共用 API 默认各自建连。Agent 不接管用户当前打开的终端或桌面。若将来要共看一个画面或操作同一终端，需要单独定义加入、退出、输入权与最后一个使用方关闭时的行为。

## Agent 接入边界

工具插件维护方法契约，接入插件负责转换为 JSON Schema 或 MCP 等外部格式。模型只看到选定的任务和业务参数，不接受模型提供的任意包名与 RPC 方法。外部调用走已认证入口，按请求或任务校验可使用的会话。外部只使用任务内引用，原始句柄、票据和凭据不进入模型上下文、日志或广播状态。原生桌面浏览器所需的登录材料只交给已认证的专用客户端。

内部插件仍按已批准的互信规则工作。运行时目前没有向普通 RPC 处理器提供可信的最终用户身份，不能依赖输入中的 `caller`、`owner` 或 `agentId` 作鉴权。外部请求与任务归属由对应的入口插件校验。工具插件使用不可预测且仅在当前实例有效的资源标识，负责过期回收、取消和停用清理。Agent 适配器不得将任意网络请求转发成内部 RPC。
