# P09 SSH 协议归 SSH 工具内部维护

生效 · 2026-12-20 · 替代 [P08](08-tools.md) 中独立发布 SSH 协议插件的决定。

## 背景

终端和文件管理器都调用 SSH 工具。只有 SSH 工具直接使用握手、跳板、通道与 SFTP。拆成两个包需要额外的安装依赖和跨插件调用，还要协调两套停用流程。

## 决策

按[直接调用方](01-ownership.md)划分边界。`ssh-tools` 在同一原生库内调用私有 [protocol 模块](../../plugins/ssh-tools/src/backend/protocol/README.md)，统一持有会话和运行时。连接管理维护档案和已信任的指纹，认证管理提供认证材料。宿主仍提供通用 SDK 和生命周期管理。

应用和未来的 Agent 接入插件共用[工具 RPC](../tools-api.md)。公开方法和会话语义保持不变。协议句柄和内部操作名只在工具内部使用。移除独立 SSH 清单、入口和发行包，不提供旧包别名。

## 代价和复审

协议更新需要重新发布 SSH 工具。若出现其他插件需要直接操作协议通道，先核对现有工具 API，再评估独立交付的必要性。

复审核对清单、公开入口和资源所有权。通过[拨号测试](../../plugins/ssh-tools/src/backend/dial/tests.rs)、[协议及停用测试](../../plugins/ssh-tools/src/backend/protocol/tests.rs)和[终端与文件管理器联调](../../plugins/workspace/tests/browser.mjs)验证。
