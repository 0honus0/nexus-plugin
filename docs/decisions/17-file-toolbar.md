# P17 文件工具栏的排序和隐藏

生效 · 2026-12-21 · 替代 [P10](10-panel-order.md) 的顺序接口，保留 [P11](11-layout-editing.md) 和 [P12](12-toolbar-wrap.md) 的提交与换行规则。

## 背景

独立窗口的搜索原来在底部，终端的搜索在顶部。两个入口分开实现使搜索无法统一参与排序和隐藏。

## 决策

[文件面板](../../plugins/file-manager/src/browser/file-manager-api.ts) 提供统一的顶部工具栏，通过 `toolbar` 和 `update:toolbar` 交换 `{ order: string[], hidden: string[] }`。编辑时点击切换可见性，拖动或方向键调整顺序，操作只修改草稿。隐藏是入口偏好，保留快捷键。编辑器显示用户隐藏的按钮，设备或功能条件不允许的按钮仍由面板过滤。

独立窗口点完成后写入文件管理器服务端偏好。终端点保存后写入工作区当前宽窄布局的 `fileToolbar` 字段。各自恢复默认，配置互不覆盖。双方只传递按钮 ID，宿主和终端无需识别按钮内容。服务端各自校验存储形状，终端未安装文件插件时仍能读写自己的布局。

## 取舍和复审

提供方和调用方需要同步更新。检查[读取与写入失败恢复](../../plugins/file-manager/tests/toolbar-order.test.mjs)、[布局取消和重置](../../plugins/workspace/tests/workspace-layout.test.mjs)与[真实浏览器交互](../../plugins/workspace/tests/browser.mjs)，包括触摸、拖动、键盘、搜索焦点以及两端独立保存。
