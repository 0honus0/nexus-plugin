# 连接管理

管理 SSH、RDP 和 VNC 连接档案、标签与认证引用。依赖 [认证管理](../credentials/README.md) 和 [SSH](../ssh/README.md)。

## 设计

- 浏览器服务提供共享目录、创建档案和按档案 ID 打开连接编辑器。打开编辑器的请求随调用方作用域取消。 [浏览器契约](src/browser/connections-client-contract.ts)
- 后端通过认证管理解析凭据，按档案拨号并核验 SSH 目标与跳板的主机密钥。拨号成功后将连接交给调用方管理。 [后端契约](src/node/connections-contract.ts)

## 功能

- 桌面磁贴用圆环显示已保存连接的总数，并按协议着色。横向磁贴在标题下显示 SSH、RDP 和 VNC 的数量。
- 搜索已保存连接、按标签筛选、编辑或复制连接。卡片显示连接地址与更新日期。
- SSH 可直连、经 SOCKS5 或 HTTP CONNECT 代理连接，也可经已保存的 SSH 跳板连接。
- 测试结果通过宿主通知显示耗时或失败原因。SSH 测试覆盖档案配置的连接路由与认证，需要时弹出主机指纹核对，也可在保存前测试。RDP 和 VNC 由宿主探测目标 TCP 端口的连通性。
