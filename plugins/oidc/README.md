# OpenID Connect

将身份提供方的一个账户绑定到 Nexus，用于登录。

## 设计

配置验证和日常登录都在独立小窗打开身份提供方。配置验证将匹配授权 `state` 的回调交回仍打开的配置表单，验证通过后保存。每次日常登录有独立的事务 Cookie。回调页建立会话，原登录页确认会话后关闭小窗。原页重载、关闭或未能确认会话时，回调页直接进入桌面。后端使用 `openid-client` 执行授权码流程和 PKCE，从已验证的 ID Token 绑定 `sub`，通过宿主加密保存客户端密钥。 [后端服务](src/node/oidc-service.ts)

## 配置

1. 在身份提供方登记 Nexus 访问地址加 `/login/oidc/callback` 作为回调地址。绑定与日常登录共用这一个地址。
2. 填入 HTTPS 签发方地址或完整的 `/.well-known/openid-configuration` URL，以及客户端 ID。这个公开 JSON 提供授权地址、令牌地址和签名公钥地址。
3. 按身份提供方的设置选择客户端认证方式。`client_secret_basic` 在授权头提交密钥，`client_secret_post` 在请求体提交密钥，`none` 用于公开客户端。
4. 点击「验证并保存」并在新窗口完成身份验证。返回登录页即可用已绑定的账户登录。
