# Nexus 官方插件

设计取舍与复审依据见[架构决策索引](docs/decisions/README.md)。

每个插件独立打包、安装和更新。插件可提供 Vue 界面、Rust 后端或两者。构建和发布工具按各插件的源码清单自动发现入口和依赖。

| 插件                                         | 功能                                       |
| -------------------------------------------- | ------------------------------------------ |
| [公共界面](plugins/ui/README.md)             | 提供卡片、页签、组合框、列表焦点和触控缩放 |
| [文档存储](plugins/document/README.md)       | 提供分块读写和列表传输策略                 |
| [基础工具](plugins/utils/README.md)          | 提供网络地址格式化、SSH 地址解析和标签分组 |
| [认证管理](plugins/credentials/README.md)    | 管理凭据                                   |
| [连接管理](plugins/connections/README.md)    | 管理 SSH、RDP、VNC 档案                    |
| [远程终端](plugins/workspace/README.md)      | 终端、服务器状态、指令和可选文件面板       |
| [文件管理器](plugins/file-manager/README.md) | 文件列表、传输、预览和编辑                 |
| [远程桌面](plugins/remote-desktop/README.md) | 远程桌面窗口、连接选择、证书确认和画面交互 |
| [OpenID Connect](plugins/oidc/README.md)     | 登录配置与授权窗口                         |
| [通行密钥](plugins/passkey/README.md)        | 登记和管理 WebAuthn 凭据                   |
| [主题](plugins/theme/README.md)              | 本地主题与控件样式                         |
| [桌面工具](plugins/desktop-tools/README.md)  | RDP、VNC、Guacamole 与浏览器客户端         |
| [SSH 工具](plugins/ssh-tools/README.md)      | SSH 拨号、PTY、SFTP、传输、归档与状态采样  |

## 开发

Go 宿主的开发构建默认读取本分支的 `catalog-dev.json`。该目录只收录已验证、可直接下载的开发包，不使用旧 Node 产物；开发包尚未发布时目录为空。测试环境可添加由下文打包命令生成的独立仓库。正式镜像默认读取 `main` 的 `catalog.json`。首发候选版本、兼容范围和依赖顺序见[独立版本与首发](DEVELOPMENT.md#独立版本与首发)。

把 [Nexus Terminal](https://github.com/0honus0/nexus-terminal) 和本仓库分别检出到同级的 `host/` 和 `plugin/`，使用匹配的分支。浏览器 SDK、Rust SDK 和格式工具由宿主维护。宿主单独构建时无需检出插件。

每个插件的 `plugins/<名称>/package.json` 统一声明版本、入口和依赖。按需在 `src/browser/`、`src/backend/`、`src/shared/` 中放置 Vue 界面、Rust 实现和本插件的协议或公开客户端。后端的 Cargo.toml 和 Cargo.lock 与清单同级。独用的代码、样式和国际化放在所属插件。多个插件直接使用的基础能力由独立插件提供，浏览器使用服务，后端使用 RPC，调用方只使用公开契约。

在插件仓库根目录执行以下命令即可构建本机架构的全部插件。

```sh
bash scripts/package-all.sh http://127.0.0.1:8765 "$PWD/dist/native"
python3 scripts/check-packages.py dist/native/catalog.json
```

[工具链与验证步骤](DEVELOPMENT.md) · [宿主加载机制](../host/docs/native-plugins.md)
