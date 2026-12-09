# Nexus 插件开发与发布

## 开发

使用 Node.js 26.13.1 与 pnpm 12.18.0。SDK 与格式化工具位于 `vendor/`。打包测试需要 Docker 和 Playwright Chromium。

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm exec playwright install chromium
pnpm test:plugin credentials
```

插件的浏览器、后端和共享契约分别位于 `src/browser`、`src/node` 和 `src/shared`，测试位于 `tests/`。跨插件复用的源码在 `shared/browser/` 和 `shared/node/` 下按功能归档。`pnpm test:sdk` 通过私有测试插件检查 SDK 在实际宿主内的集成。可用 `NEXUS_TEST_IMAGE` 指定本地候选镜像。

局域网浏览器测试使用 `NEXUS_TEST_CDP` 指定 Chrome 地址，`NEXUS_TEST_CDP_BIND` 指定测试宿主的中继地址。验证 Windows 下载落盘时，另外提供浏览器机器上的独立目录 `NEXUS_TEST_CDP_DOWNLOAD_DIR`。

开发后端插件时，先运行 `pnpm --dir plugins/<插件目录名> build`，再通过宿主的 `PLUGIN_DIRECTORIES` 指定本地插件目录。验证完整浏览器界面时，将构建产物打包并从本地测试仓库安装。 [本地目录加载示例](https://github.com/0honus0/nexus-terminal/blob/dev/docs/host-guide.md#本地目录插件)

## CI

推送到 `main` 或向它提交 PR 时，CI 测试有改动的插件及其直接和间接依赖方。共享源码、构建配置或锁文件等仓库级改动运行全套插件测试。只改根目录 `catalog.json` 时仍运行格式和工具检查，插件矩阵为空。手动运行 CI 会测试全部插件。

```sh
gh workflow run ci.yml --ref main
```

## 发布

插件通过 `peerDependencies.nexus-terminal` 声明最低宿主版本，例如 `>=0.0.2`。宿主读取该声明的下限，版本达到下限即可加载。使用新增宿主能力时提高最低版本。

同一 `0.0.x` 系列的兼容更新递增正式版本的补丁号，例如 `0.0.2`、`0.0.3`。插件间依赖通过 `nexus.dependsOn` 声明。用 `~0.0.2` 可覆盖从 `0.0.2` 起的 `0.0.x` 正式补丁版本。提供方改变公开契约时，同步调整调用方和依赖范围，并用实际打包的 SDK 及插件验证安装和调用。

插件 CI 从本体 `dev` 的最新代码构建测试镜像，供各插件及预发布打包复用。手动预发布也使用本体 `dev`。`pnpm test:plugin` 和正式发布验证默认拉取 `scripts/ci/host-image.txt` 中的本体 `latest` 镜像。显式设置 `NEXUS_TEST_IMAGE` 时使用指定镜像。额外的原生端到端测试由插件通过 `test:native` 声明，在 CI 和发布验证中运行。

插件提高最低宿主版本时，先发布满足该范围的正式宿主镜像，再合入对应的插件版本。

在空数据库验证当前首版结构。新版插件更新 `plugins/<插件目录名>/package.json` 的 `version` 后合入 `main`。主分支的 CI 通过后，自动打包尚未进入市场的版本，按依赖顺序发布并生成 `<插件目录名>/v<版本>` 标签。需要重试时可从 `main` 手动选择插件。

```sh
gh workflow run release.yml --ref main -f plugin=ssh
```

发布流程校验产物后更新 `main` 的 `catalog.json`。已经列入市场的版本会跳过。 [插件发布](https://github.com/0honus0/nexus-plugin/releases) · [官方插件目录](https://raw.githubusercontent.com/0honus0/nexus-plugin/main/catalog.json)
