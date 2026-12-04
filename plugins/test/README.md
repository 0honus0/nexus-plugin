# SDK 测试插件

私有测试插件，用于从打包产物验证 SDK 与实际宿主的集成。

## 设计

浏览器和 Node.js 入口消费测试提供方注册的服务。测试宿主打包并安装这两个插件，再验证依赖作用域、数据库、加密、HTTP、WebSocket、应用窗口与 UI 组件。 [测试提供方](tests/fixtures/provider/) · [运行时测试](tests/sdk-runtime.test.ts)

## 测试

在仓库根目录执行 `pnpm test:sdk`。可通过 `NEXUS_TEST_IMAGE` 选择要验证的宿主镜像。 [开发与测试](../../DEVELOPMENT.md)
