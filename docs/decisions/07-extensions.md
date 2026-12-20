# P07 通用登录扩展与存储迁移

生效 · 2026-12-20 · 补充 [P06](06-remote-access.md)，对应宿主 H07

## 背景

登录步骤和可备份包名由宿主维护时，增加提供方需要同步发布宿主。把本机密文放入普通 JSON 还会导致跨机恢复后无法读取。

## 决策

插件通过清单和公开 SDK 注册扩展。登录插件声明 nexus.login，注册 login.status、login.handle 和匹配的浏览器登录贡献。配置与绑定操作使用已登录接口。匿名页面需要的前端依赖必须自行声明 nexus.prelogin。普通插件使用服务或 RPC，不要求宿主认识任何业务方法。

所有已安装原生插件的服务端存储和引用自动备份。可迁移秘密使用 storage.commit 配合 secret.get，普通配置和密钥原子更新或删除。OIDC 客户端密钥和认证管理使用相同机制。通行密钥只备份服务端登记数据。浏览器本地设置不参与迁移。

## 代价与复审

启用登录扩展即信任其认证结果。恢复会替换已有配置，换域名后可能仍需重新绑定。验证匿名页面无法访问管理接口、撤销入口、密钥不进入普通 JSON、跨主机恢复后可真实登录。主题脚本只读取 SDK 的 useUiThemeMode，CSS 使用公开变量和原生 light-dark()。

[开发说明](../../DEVELOPMENT.md) · [登录与密钥测试](../../plugins/oidc/src/backend/authorization/tests.rs) · [登记测试](../../plugins/passkey/src/backend/tests.rs)
