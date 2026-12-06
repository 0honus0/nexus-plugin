# Nexus 插件

本仓库为 Nexus Terminal 提供连接、终端、文件、远程桌面和登录插件。插件独立构建和发布，可在本体的插件市场预览依赖后安装。 [官方插件目录](https://raw.githubusercontent.com/0honus0/nexus-plugin/main/catalog.json) · [插件发布](https://github.com/0honus0/nexus-plugin/releases)

浏览器和 Node.js 入口通过本体 SDK 使用窗口、通信、状态、数据库和加密能力。插件通过 `nexus.dependsOn` 声明直接依赖，用 `ctx.provide` 和 `ctx.use` 发布和消费服务。 [Nexus Terminal 本体](https://github.com/0honus0/nexus-terminal)

## 插件文档

| 插件                                           | 类型     |
| ---------------------------------------------- | -------- |
| [认证管理](plugins/credentials/README.md)      | 应用     |
| [连接管理](plugins/connections/README.md)      | 应用     |
| [连接空间](plugins/workspace/README.md)        | 应用     |
| [文件管理器](plugins/file-manager/README.md)   | 应用     |
| [远程桌面](plugins/remote-desktop/README.md)   | 应用     |
| [OpenID Connect](plugins/oidc/README.md)       | 应用     |
| [通行密钥](plugins/passkey/README.md)          | 应用     |
| [SSH](plugins/ssh/README.md)                   | 扩展     |
| [Remote Tools](plugins/remote-tools/README.md) | 扩展     |
| [主题](plugins/theme/README.md)                | 应用     |
| [SDK 测试插件](plugins/test/README.md)         | 私有测试 |

[开发、测试与发布](DEVELOPMENT.md)
