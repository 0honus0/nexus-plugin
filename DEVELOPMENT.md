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

## 代码归属与交付边界

- 插件自行管理请求、窗口、可变状态和资源释放。文件管理器和终端各自持有 HTTP 客户端，按业务选择视图、会话或后台操作的生命周期。仅把语义相同且不持有业务资源的协议处理放入共享目录，例如 SSH 指纹确认和语言选择。保留少量相似代码，避免引入跨插件的基类或全局状态。
- 浏览器通过宿主 SDK 和清单声明的服务调用其他插件。类型引用只描述契约。共享目录可以引用公开契约类型。运行时 Schema 放在所属模块的 `src/shared`，请求到达 Rust 后仍按当前协议独立校验。宿主只处理通用传输、身份和存储约束。导入边界由 `scripts/browser-boundaries.test.mjs` 检查，构建还会检查动态分包有没有夹带其他插件的浏览器实现。
- 优先沿用 xterm 官方扩展、Vue I18n 的局部消息、VueUse 和浏览器取消信号。跨协议的错误分类、命令是否已派发、输入法和多指手势冲突由业务模块决定。引入新库前核对目标平台、卸载路径、重复打包代价和测试收益。
- 终端关闭来源前调用文件服务的 `prepareClose(ownerId, attempt)`。草稿或保存中的预览会阻止关闭。放弃关闭时取消本次信号，允许继续编辑。真正释放来源后保留可读预览。文件传输的首批快照需要等待 `more: false` 才能替换原任务和释放重试句柄。
- 本轮沿用开发版本 0.0.2。工作区和文件管理器必须同时重新构建并更新，文件管理器前后端使用同一份包。正式发布时为新契约分配新版本并提升消费者的依赖下限，先验证从已发布组合更新的计划。禁止使用方法探测或回退读取旧格式。

## 本地插件目录

根目录的 `catalog.json` 记录已发布版本。开发和联调请使用本次构建输出的 `dist/native/catalog.json`。

```sh
bash scripts/package-all.sh http://127.0.0.1:8765 "$PWD/dist/native"
python3 scripts/check-packages.py dist/native/catalog.json
python3 -m http.server 8765 --bind 127.0.0.1 --directory dist/native
```

完整打包自动构建宿主浏览器 SDK、插件前端与后端。第二个参数为绝对路径。每份源码清单对应一个本机归档，归档和 `catalog.json` 位于指定目录。首个参数决定目录中的下载地址，本地测试时向市场添加 `http://127.0.0.1:8765/catalog.json`。如使用容器，应将基址改为宿主进程可访问的地址。

新增同类插件只需在 `plugins/<目录>/` 提交清单、实现和插件文档，并更新根目录的文档索引。通用打包、校验和发布脚本无需增加名单。删除插件时同步处理调用方依赖，保留已发布的历史记录。脚本忽略删除源码后残留的构建目录，仍会拒绝缺失清单的源码、入口不匹配以及缺失或不兼容的依赖。

- `package.json` 使用 `@nexus-terminal/<目录>`。构建工具依据 `src/browser/index.ts`、`Cargo.toml` 和 `src/backend/lib.rs` 核对 `nexus.entry`。声明 `authMethods: true` 需要同时提供前后端入口，登录权限仍由宿主审核。
- 浏览器包必须提供非空的 `index.js`、`index.css` 和 `third-party-licenses.md`。额外的必需文件在插件自己的 `required-files.txt` 中每行列一个，例如 `dist/browser/worker.wasm` 或 `NOTICE`。此文件只用于校验，不会把任意路径加入归档。构建、离线检查和发布会核对这些文件。
- `check-packages.py` 校验完整本机目录。它逐项比较源码、目录和包内清单，核实平台、ELF 架构、归档内容与摘要，不执行归档中的代码。

仅验证工作区后端时可运行 `bash scripts/package-native.sh http://127.0.0.1:8765 dist/headless`。默认沿工作区的 `nexus.dependsOn` 自动收集传递依赖。在命令末尾追加插件目录名时只打包明确指定的插件。该模式从同一份清单移除浏览器入口，登录插件安装需使用完整包。

## 宿主集成测试

使用上一步的本地构建，测试会启动临时实例和回环服务，无需自行启动 HTTP 服务。

```sh
export NEXUS_TEST_CATALOG="$PWD/dist/native/catalog.json"
go -C ../host test -race -count=1 ./...
pnpm exec playwright install --with-deps --only-shell chromium
pnpm --dir ../host build:frontend
pnpm --dir ../host build:backend
NEXUS_TEST_PASSKEY_CATALOG="$NEXUS_TEST_CATALOG" NEXUS_TEST_OIDC_BROWSER=1 go -C ../host test -count=1 -run '^(TestNativeOIDC|TestPasskeyLogin)$' ./tests/host
node plugins/workspace/tests/browser.mjs
node plugins/remote-desktop/tests/browser.mjs
```

Chromium 通过市场安装工作区，核对临时 SSH 主机指纹，检查终端输入、链接、会话切换、挂起恢复、移动触控及文件编辑。SSH 测试服务使用内存文件系统。详见[工作区浏览器回归](plugins/workspace/README.md#浏览器回归)。桌面和认证测试的覆盖范围见各插件文档。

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

自动发布按依赖顺序创建 `<目录>/v<版本>` 标签和 Release 草稿。原生插件每个版本有两个 Linux glibc ABI 1 分发包。纯浏览器插件只发布一份不带平台字段的前端包，取自 amd64 的验证产物。上传后重新下载核对清单和 SHA-256，全部通过后再公开。所有选中版本就绪后，发布任务通过单次非强制更新把新记录追加到 [官方目录](https://raw.githubusercontent.com/0honus0/nexus-plugin/main/catalog.json)。

若只有目录发生并发更新，任务会重读并合并。若源码发生变化，旧任务停止发布。部分上传失败时优先重跑原任务，已上传的同名文件必须与验证产物一致。若标签指向不同源码、公开版本缺少必要文件或摘要不一致，停止重试并检查发布记录，修正后使用新版本。
