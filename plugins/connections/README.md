# 连接管理

管理 SSH、RDP 和 VNC 连接档案、标签与认证引用。依赖 [认证管理](../credentials/README.md) 和 [SSH](../ssh/README.md)。

## 设计

- 浏览器服务提供共享目录、连接编辑器、SSH 测试和远程桌面启动入口。远程桌面插件注册实际的窗口打开操作。 [浏览器契约](src/browser/connections-client-contract.ts)
- 后端通过认证管理解析凭据，按档案拨号并核验 SSH 目标与跳板的主机密钥。拨号成功后将连接交给调用方管理。 [后端契约](src/node/connections-contract.ts)

## 功能

- 按协议或标签筛选和编辑已保存连接。
- SSH 可直连、经 SOCKS5 或 HTTP CONNECT 代理连接，也可经已保存的 SSH 跳板连接。
- 保存前可测试 SSH 连接。失败结果标明路由、代理、跳板、转发或目标阶段。连接时可确认首次连接或变更的主机指纹。
