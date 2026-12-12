# 构建和验证官方插件

在 `plugin/` 根目录执行。使用 Node.js 26.13.1、pnpm 12.18.0、Rust 1.89 或更高版本、Cargo、本机 C 工具链、Bash 和 Python 3。目标平台为 Linux glibc amd64 或 arm64。宿主集成测试另需 Go 1.27.5。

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
