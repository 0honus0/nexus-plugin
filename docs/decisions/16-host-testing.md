# P16 宿主集成测试与 SDK 边界

生效 · 2026-12-20

## 背景和决策

宿主后端按 Go 内部包边界组织。插件工程的 CI 从所选宿主源码构建 `backend/integration` 测试程序，在该目录运行。终端浏览器测试使用该套件的隔离 SSH 服务。源码构建时，前端压缩资源随 `host/backend/dist/bundle` 传递给镜像构建任务。

插件运行时代码继续使用公开 SDK、服务和 RPC。测试工具可以启动宿主提供的测试程序，不能把宿主内部实现作为插件依赖。

## 取舍和复审

跨仓库测试依赖所选宿主的测试目录与构建产物布局。变更时核对 [CI](../../.github/workflows/ci.yml)、[终端浏览器测试](../../plugins/workspace/tests/browser.mjs) 和 [开发指南](../../DEVELOPMENT.md)。
