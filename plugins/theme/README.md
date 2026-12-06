# 主题

安装后，从桌面打开「主题」，分别编辑浅色和深色。可以用取色器或十六进制值调整主色、桌面底色、背景、面板、标题栏、文字及边框，也可以调整控件、卡片、普通窗口和弹窗的圆角。

在「设置 → 外观 → 主题来源」选择「自定义浅色」或「自定义深色」。选中的主题会实时应用调整，切回「内置主题」即可恢复本体配色。深色的初始配色采用中性灰黑和灰蓝。桌面的四种壁纸继续可选。

浅色和深色的编辑值分别保存在当前浏览器。「恢复默认」只重置正在编辑的方案。本体保存主题来源，停用插件后回退到内置主题。

插件通过 `ctx.contribute({ themes })` 注册两个方案。主题变量引用插件作用域内维护的 CSS 变量，宿主管理应用、切换和撤销覆盖。 [本体主题 API](https://github.com/0honus0/nexus-terminal/blob/dev/docs/plugin-architecture.md#主题插件)

## 本地开发

在插件仓根目录执行构建和打包，再通过 Nexus 的本地测试仓库安装产物。

```sh
pnpm --dir plugins/theme build
pnpm --dir plugins/theme pack
docker build -t nexus-theme-test ../nexus-terminal
NEXUS_TEST_IMAGE=nexus-theme-test pnpm test:plugin theme
```
