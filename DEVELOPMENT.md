# 构建和验证官方插件

在 `plugin/` 根目录执行。使用 Node.js 26.13.1、pnpm 12.18.0、Rust 1.89 或更高版本、Cargo、本机 C 工具链、Bash 和 Python 3.11 或更高版本。目标平台为 Linux glibc amd64 或 arm64。宿主集成测试另需 Go 1.27.5。

## 浏览器与原生模块

```sh
pnpm --dir ../host install --frozen-lockfile
pnpm --dir ../host build:sdk
pnpm install --frozen-lockfile
pnpm check
pnpm test:unit
pnpm build
bash scripts/check-rust.sh
```

浏览器入口为 `src/browser/index.ts`，输出到各插件的 `dist/browser/`。构建时校验入口、分块和外部导入。Rust 入口为 `src/backend/lib.rs`。检查脚本逐个运行 rustfmt、Clippy 和单元测试，含远程桌面的跨语言契约验证。

## 本地插件目录

根目录的 `catalog.json` 记录已发布版本。开发和联调请使用本次构建输出的 `dist/native/catalog.json`。

```sh
bash scripts/package-all.sh http://127.0.0.1:8765 "$PWD/dist/native"
python3 scripts/check-packages.py dist/native/catalog.json
python3 -m http.server 8765 --bind 127.0.0.1 --directory dist/native
```

完整打包自动构建宿主浏览器 SDK、插件前端与后端。第二个参数为绝对路径。生成的十个归档和 `catalog.json` 位于指定目录。首个参数决定目录中的下载地址，本地测试时向市场添加 `http://127.0.0.1:8765/catalog.json`。如使用容器，应将基址改为宿主进程可访问的地址。

仅验证工作区后端时可运行 `bash scripts/package-native.sh http://127.0.0.1:8765 dist/headless`。在命令末尾追加插件目录名可指定打包范围。该模式从同一份清单移除浏览器入口，登录插件安装需使用完整包。

## 宿主集成测试

使用上一步的本地构建，测试会启动临时实例和回环服务，无需自行启动 HTTP 服务。

```sh
export NEXUS_TEST_CATALOG="$PWD/dist/native/catalog.json"
go -C ../host test -race -count=1 ./...
pnpm exec playwright install --with-deps --only-shell chromium
pnpm --dir ../host build:frontend
pnpm --dir ../host build:backend
NEXUS_TEST_PASSKEY_CATALOG="$NEXUS_TEST_CATALOG" NEXUS_TEST_OIDC_BROWSER=1 go -C ../host test -count=1 -run '^(TestNativeOIDC|TestPasskeyLogin)$' ./cmd/nexus
node plugins/workspace/tests/browser.mjs
node plugins/remote-desktop/tests/browser.mjs
```

Chromium 通过插件市场安装工作区，核对临时 SSH 主机指纹，验证终端输入和回显，再在文件管理器中编辑、保存并重新打开文件。SSH 测试服务使用内存文件系统。桌面和认证测试的覆盖范围见各插件文档。

## 独立版本与首发

各插件独立使用 `MAJOR.MINOR.PATCH` 正式版本。浏览器和后端共用 `plugins/<目录>/package.json` 的版本，原生插件的 `Cargo.toml` 和 `Cargo.lock` 也必须一致。更改版本后，在该插件目录运行 `cargo check` 更新锁文件并核对差异。宿主最低版本由 `peerDependencies.nexus-terminal` 声明，官方插件使用 `>=0.0.2` 这样的下限。插件间依赖通过 `nexus.dependsOn` 声明，使用 `~0.0.3` 时允许同一 `0.0.x` 系列中从 `0.0.3` 起的补丁更新。

**Go 版首次正式发布前需要升级版本。** 本轮开发沿用了原目录中九个原生插件的 `0.0.2` 和主题的 `0.0.1`。已发布的包、标签和目录项不可覆盖。先发布与新 ABI 和浏览器 SDK 匹配的正式宿主镜像，再以该宿主的版本为各插件设置最低版本。按发布计划提高九个原生插件的版本，并把调用方依赖下限同步提高到提供新契约的版本。若采用下一补丁号，九个原生插件为 `0.0.3`，相互依赖使用 `~0.0.3`，主题为 `0.0.2`。这是首发示例，不会自动改动版本。

## 在本地演练

以下命令均在 `plugin/` 执行，无需 GitHub 写入权限。日常开发使用 `check` 校验宿主、插件版本、入口和依赖图，再用离线测试在临时目录模拟升级、双架构发布与失败重试。

```sh
python3 scripts/release.py check
python3 scripts/test_release.py
```

准备正式版本后，用 `plan` 预览待发布的标签。清单和已发布版本完全匹配时跳过，版本回退或同版本清单冲突会报错。手动选择单个插件时，如果所需依赖尚无兼容正式包，先发布依赖。历史 Node 后端包无法满足原生依赖。

```sh
python3 scripts/release.py plan
python3 scripts/release.py plan --plugin ssh --version 0.0.3
```

从同一轮 CI 下载并解压两个产物 `nexus-plugins-linux-amd64` 和 `nexus-plugins-linux-arm64`，分别放在 `dist/release/amd64/` 和 `dist/release/arm64/`，各目录包含本机架构的 `catalog.json` 和 `.tgz`。以下命令仅把合并预览输出到 `dist/`，支持同样的单插件选择参数。

```sh
python3 scripts/release.py preview --artifacts dist/release > dist/catalog-preview.json
```

## 正式发布

[Plugin CI](.github/workflows/ci.yml) 在 PR、重构分支推送及手动检查时只读运行。两台 Linux 运行器固定同一宿主提交，分别打包并验证 amd64、arm64。重构分支没有发布任务。向官方仓库 `main` 推送后，[Plugin Release](.github/workflows/release.yml) 调用同一套检查，全部通过才由独立任务取得 `contents: write`。希望单独重试某个插件时，在 GitHub Actions 选择 `Plugin Release`、`main` 和插件目录名，可填写当前版本进行复核。例如首发示例中的 SSH 插件可以用以下命令触发正式发布。

```sh
gh workflow run release.yml --ref main -f plugin=ssh -f version=0.0.3
```

自动发布按依赖顺序创建 `<目录>/v<版本>` 标签和 Release 草稿。原生插件每个版本有两个 Linux glibc ABI 1 分发包。主题只发布一份不带平台字段的前端包，取自 amd64 的验证产物。上传后重新下载核对清单和 SHA-256，全部通过后再公开。所有选中版本就绪后，发布任务通过单次非强制更新把新记录追加到 [官方目录](https://raw.githubusercontent.com/0honus0/nexus-plugin/main/catalog.json)。

若只有目录发生并发更新，任务会重读并合并。若源码发生变化，旧任务停止发布。部分上传失败时优先重跑原任务，已上传的同名文件必须与验证产物一致。若标签指向不同源码、公开版本缺少必要文件或摘要不一致，停止重试并检查发布记录，修正后使用新版本。
