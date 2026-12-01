# 插件开发与发布

## 开发

使用 Node.js 26.13.1 与 pnpm 12.18.0。SDK 与格式化工具位于 `vendor/`。打包测试需要 Docker 和 Playwright Chromium。

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm exec playwright install chromium
pnpm test:plugin credentials
```

插件的浏览器、后端和共享契约分别位于 `src/browser`、`src/node` 和 `src/shared`，测试位于 `tests/`。跨插件复用的源码位于仓库根目录的 `shared/`。`pnpm test:sdk` 通过私有测试插件检查 SDK 在实际宿主内的集成。可用 `NEXUS_TEST_IMAGE` 指定本地候选镜像。

局域网浏览器测试使用 `NEXUS_TEST_CDP` 指定 Chrome 地址，`NEXUS_TEST_CDP_BIND` 指定测试宿主的中继地址。验证 Windows 下载落盘时，另外提供浏览器机器上的独立目录 `NEXUS_TEST_CDP_DOWNLOAD_DIR`。

## 发布

插件通过 `peerDependencies.nexus-terminal` 声明适用的宿主版本，通过 `nexus.dependsOn` 声明运行时插件依赖。提供方改变公开契约时，同步调整调用方和依赖范围，并用实际打包的 SDK 及插件验证安装和调用。

`pnpm test:plugin`、CI 和发布流程默认拉取 `scripts/ci/host-image.txt` 中的本体 `latest` 镜像。显式设置 `NEXUS_TEST_IMAGE` 时，直接使用指定镜像。有额外原生端到端测试的插件在自己的 `package.json` 中声明 `test:native`，CI 和正式发布会在常规套件之后运行它。

在空数据库验证当前首版结构。按宿主、提供方、消费方的依赖顺序交付。每个插件发布标签只选择一个插件，格式为 `<插件目录名>/v<版本>`。发布流程打包、校验产物并更新官方目录。 [插件发布](https://github.com/0honus0/nexus-plugin/releases) · [官方插件目录](https://raw.githubusercontent.com/0honus0/nexus-plugin/catalog/catalog.json)
