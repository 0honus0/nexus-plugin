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

`pnpm test:unit` 包含公共界面插件的组件测试，单独运行这些测试可用 `pnpm test:ui`。

浏览器入口为 `src/browser/index.ts`，输出到各插件的 `dist/browser/`。构建时校验入口、分块和外部导入。若构建产物有 `index.css`，[构建脚本](scripts/build.mjs) 自动在入口导出 `stylesheet`，用 `import.meta.url` 解析样式地址。本体按激活实例挂载和移除样式，插件无需操作页面的 `link`。Rust 入口为 `src/backend/lib.rs`。检查脚本逐个运行 rustfmt、Clippy 和单元测试，含桌面工具的跨语言契约验证。

## 代码归属与交付边界

- 插件自行管理请求、窗口、可变状态和资源释放。文件管理器和终端各自持有 HTTP 客户端，按业务选择视图、会话或后台操作的生命周期。SSH 指纹信任契约归连接管理，确认界面、语言资源和回退逻辑归各自插件。通用行为通过基础插件的公开服务或 RPC 提供，取舍见[架构决策](docs/decisions/README.md)。
- 浏览器通过宿主 SDK 和清单声明的服务调用其他插件。可选服务的消费者只能通过 `import type` 或 `export type` 等纯类型语法引用公开契约。必需依赖公开的运行时 Schema 放在所属模块的 `src/shared`，请求到达 Rust 后仍按当前协议独立校验。宿主只处理通用传输、身份和存储约束。导入边界由 `scripts/browser-boundaries.test.mjs` 检查，构建还会检查动态分包有没有夹带其他插件的浏览器实现。
- 优先沿用 xterm 官方扩展、Vue I18n 的局部消息、VueUse 和浏览器取消信号。跨协议的错误分类、命令是否已派发、输入法和多指手势冲突由业务模块决定。引入新库前核对目标平台、卸载路径、重复打包代价和测试收益。
- 文件服务可用时，终端关闭来源前调用其 `prepareClose(ownerId, attempt)`。草稿或保存中的预览会阻止关闭。放弃关闭时取消本次信号，允许继续编辑。真正释放来源后保留可读预览。文件传输的首批快照需要等待 `more: false` 才能替换原任务和释放重试句柄。
- 工作区可以独立安装和更新。需要文件面板时，另行安装并启用兼容版本的文件管理器。文件管理器的前后端使用同一份包。跨插件契约变化时，同步构建并验证提供方与消费者，调整版本范围。禁止使用方法探测或回退读取旧格式。

## 本地插件目录

根目录的 `catalog.json` 和 `catalog-dev.json` 分别记录正式版和开发版。开发和联调请使用本次构建输出的 `dist/native/catalog.json`。

```sh
bash scripts/package-all.sh http://127.0.0.1:8765 "$PWD/dist/native"
python3 scripts/check-packages.py dist/native/catalog.json
python3 -m http.server 8765 --bind 127.0.0.1 --directory dist/native
```

完整打包自动构建宿主浏览器 SDK、插件前端与后端。安装依赖后，脚本执行 `python3 scripts/release.py check --sdk node_modules/nexus-terminal`，检查实际解析到的 SDK 与宿主同版本，并校验两个公开入口的 JavaScript 和类型声明。仅使用后端时无需生成浏览器 SDK。第二个参数为绝对路径。每份源码清单对应一个本机归档，归档和 `catalog.json` 位于指定目录。首个参数决定目录中的下载地址，本地测试时向市场添加 `http://127.0.0.1:8765/catalog.json`。如使用容器，应将基址改为宿主进程可访问的地址。

各插件自行维护语言资源和简单业务界面。多个插件直接使用的基础库按能力封装成插件。插件通过清单依赖和公开服务或 RPC 调用，禁止跨插件导入实现。

新增同类插件只需在 `plugins/<目录>/` 提交清单、实现和插件文档，并更新根目录的文档索引。通用打包、校验和发布脚本无需增加名单。删除插件时同步处理调用方依赖，保留已发布的历史记录。脚本忽略删除源码后残留的构建目录，仍会拒绝缺失清单的源码、入口不匹配以及缺失或不兼容的必需依赖。

- `package.json` 使用 `@nexus-terminal/<目录>`。构建工具依据 `src/browser/index.ts`、`Cargo.toml` 和 `src/backend/lib.rs` 核对 `nexus.entry`。登录插件需要双入口，声明 `nexus.login` 并注册 `login.status` 和 `login.handle`。匿名页面的前端依赖声明 `nexus.prelogin: true`，详见 [P07](docs/decisions/07-extensions.md)。
- `nexus.dependsOn` 声明必需依赖。`nexus.optionalServices` 按插件名声明可选浏览器服务的版本范围，仅在提供方已启用且版本匹配时绑定。它不触发安装、不影响发布顺序，也不授予后端 RPC 权限。消费者必须有浏览器入口，不能声明自身或重复声明必需依赖。
- 浏览器包必须提供非空的 `index.js` 和 `third-party-licenses.md`。应用还需提供 `index.css`，带样式的扩展在 `required-files.txt` 中声明 `dist/browser/index.css`。额外的必需文件在插件自己的 `required-files.txt` 中每行列一个，例如 `dist/browser/worker.wasm` 或 `NOTICE`。此文件只用于校验，不会把任意路径加入归档。构建、离线检查和发布会核对这些文件。
- `check-packages.py` 校验完整本机目录。它逐项比较源码、目录和包内清单，核实平台、ELF 架构、归档内容与摘要，不执行归档中的代码。

仅验证工作区后端时可运行 `bash scripts/package-native.sh http://127.0.0.1:8765 dist/headless`。默认沿工作区的 `nexus.dependsOn` 自动收集传递依赖。在命令末尾追加插件目录名时只打包明确指定的插件。该模式从清单副本移除浏览器入口和 `optionalServices`。纯后端模式会去掉仅提供浏览器入口的依赖。工作区的后端依赖为连接、凭据、文档存储和 SSH 工具。登录插件需使用完整包，纯后端模式会在构建前拒绝登录插件，并在其他插件的清单副本中移除浏览器依赖的公开标记 `prelogin`。

## 宿主集成测试

使用上一步的本地构建，测试会启动临时实例和回环服务，无需自行启动 HTTP 服务。

```sh
export NEXUS_TEST_CATALOG="$PWD/dist/native/catalog.json"
go -C ../host test -race -count=1 ./...
pnpm exec playwright install --with-deps --only-shell chromium
pnpm --dir ../host build:frontend
pnpm --dir ../host build:backend
NEXUS_TEST_PASSKEY_CATALOG="$NEXUS_TEST_CATALOG" NEXUS_TEST_OIDC_BROWSER=1 go -C ../host test -count=1 -run '^(TestNativeOIDC|TestPasskeyLogin)$' ./backend/integration
node plugins/workspace/tests/browser.mjs
node plugins/remote-desktop/tests/browser.mjs
```

Chromium 通过市场先安装工作区，再单独安装文件管理器，核对临时 SSH 主机指纹，检查终端输入、链接、会话切换、挂起恢复、移动触控及文件编辑。SSH 测试服务使用内存文件系统。详见[工作区浏览器回归](plugins/workspace/README.md#浏览器回归)。桌面和认证测试的覆盖范围见各插件文档。

## 独立版本与首发

Go 宿主、浏览器 SDK 和十三个官方插件的首发候选版本为 `0.0.1`。`peerDependencies.nexus-terminal`、`nexus.dependsOn` 和 `nexus.optionalServices` 均使用 `~0.0.1`，允许后续 `0.0.x` 补丁更新。使用新目录和同一套 Go 宿主 SDK，不混用历史 Node 产物。C ABI 版本保持 `1`。版本号表示候选清单，是否发布以实际标签、Release 和目录为准。

1. 在相同宿主提交上验证适配的浏览器 SDK、两个 Linux 平台的安装包和依赖计划。历史版本号可能重叠，联调时同时核对构建来源、浏览器 SDK 导出和原生 ABI。
2. 正式发布获批后，先交付宿主的双架构镜像及同版本 SDK，再向插件仓库正式分支交付与该宿主匹配的插件。首次安装使用新数据目录，不导入旧开发数据或旧版归档。
3. 以 `plan` 给出的依赖顺序为准。先交付文档存储、公共界面和基础工具，再交付凭据和连接，随后交付 SSH 工具与桌面工具。工作区、文件管理器和远程桌面彼此没有发布顺序限制。OIDC、通行密钥和主题只要求对应宿主。新目录应包含九个原生插件的 18 个 Linux 包，以及主题、公共界面、基础工具和远程桌面各一份浏览器包。等全部包校验成功后再追加目录记录。

后续各插件独立采用 `MAJOR.MINOR.PATCH`。浏览器和后端共用 `plugins/<目录>/package.json` 的版本，原生插件的 `Cargo.toml` 和 `Cargo.lock` 也必须一致。更改版本后，在该插件目录运行 `cargo check` 更新锁文件并核对差异。新增能力时按实际引入版本提高依赖下限，破坏性变更需另开兼容范围并同步更新消费者。

## 在本地演练

以下命令均在 `plugin/` 执行，无需 GitHub 写入权限。日常开发使用 `check` 校验宿主、插件版本、入口、依赖图和历史版本冲突，再用离线测试在临时目录模拟升级、双架构发布与失败重试。

```sh
python3 scripts/release.py check
python3 scripts/test_release.py
```

准备正式版本后，用 `plan` 预览待发布的标签。清单和已发布版本完全匹配时跳过，版本回退或同版本清单冲突会报错。手动选择单个插件时，如果所需依赖尚无兼容正式包，先发布依赖。历史 Node 后端包无法满足原生依赖。

```sh
python3 scripts/release.py plan
python3 scripts/release.py plan --plugin document --version 0.0.1
```

从同一轮 CI 下载并解压两个产物 `nexus-plugins-linux-amd64` 和 `nexus-plugins-linux-arm64`，分别放在 `dist/release/amd64/` 和 `dist/release/arm64/`，各目录包含本机架构的 `catalog.json` 和 `.tgz`。以下命令仅把合并预览输出到 `dist/`，支持同样的单插件选择参数。

```sh
python3 scripts/release.py preview --artifacts dist/release > dist/catalog-preview.json
```

## CI 和手动发布

[Plugin CI](.github/workflows/ci.yml) 在向 `dev`、`main` 推送、提交 PR 或手动运行时执行。检查 `dev` 的推送、PR 和未指定 `host_ref` 的手动运行时，从宿主 `dev` 分支解析一次提交，后续所有任务使用该提交构建浏览器 SDK、原生 SDK 和镜像，避免同版本开发包缺少新接口。正式分支默认选择目标渠道最新的兼容宿主 Release，按标签固定宿主提交，核对浏览器 SDK 的 SHA-256，并使用该提交的原生 SDK 和测试代码。镜像按渠道对应的版本标签拉取，再复核提交，避免同一提交的开发和正式构建混用。首次没有兼容 Release 时从同名宿主分支构建。手动指定 `host_ref` 可固定联调分支或提交。所有来源都先检查宿主集成测试目录和 SSH 测试服务，再在构建时用实际 SDK 做类型检查。下载或摘要校验失败会终止流程。

- **检查** 校验版本与依赖顺序，运行离线发布测试、Rust 格式检查、Clippy、单测及桌面契约检查。
- **构建** 浏览器资源只产出一次。amd64 和 arm64 分别在原生运行器上编译动态库与带竞态检测的宿主集成测试程序。
- **验证** 两个架构组包、核对清单与摘要、执行集成测试并在宿主镜像安装。amd64 额外用 Chromium 验证登录、连接管理、工作区和远程桌面。

[Plugin Release](.github/workflows/release.yml) 只接受手动触发。选择分支后使用该分支当前提交成功的推送或手动 CI 产物，保存期为 14 天。若缺失，先运行 CI。默认按依赖顺序发布该渠道所有未发布版本。填写 `plugin` 可指定单个插件，`version` 可再检查一次清单版本。首次手动运行前，默认分支须包含该工作流。

| 分支   | 标签                        | 目录               |
| ------ | --------------------------- | ------------------ |
| `dev`  | `<目录>/v<版本>-dev` 预发布 | `catalog-dev.json` |
| `main` | `<目录>/v<版本>`            | `catalog.json`     |

`check`、`plan` 和 `preview` 默认读取正式目录。开发渠道预演与单插件发布示例

```sh
python3 scripts/release.py plan --branch dev --plugin document --version 0.0.1
gh workflow run release.yml --ref dev -f plugin=document -f version=0.0.1
```

版本取自各插件清单，同一渠道内已经公开的版本不可替换。原生插件发布两个 Linux glibc ABI 1 包，纯浏览器插件发布一份通用包。草稿上传后重新下载并核对 SHA-256，全部选中版本就绪后再非强制更新对应目录。目录提交由工作流令牌写入，需要继续发布另一插件时先对新提交运行 CI。

若只有目录发生并发更新，任务会重读并合并。若源码发生变化，旧任务停止发布。部分上传失败时优先重跑原任务，已上传的同名文件必须与验证产物一致。若标签指向不同源码、公开版本缺少必要文件或摘要不一致，停止重试并检查发布记录，修正后使用新版本。
