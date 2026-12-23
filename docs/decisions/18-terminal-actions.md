# P18 远程终端按窗口宽度折叠操作

生效 · 2026-12-23

## 背景与决策

窄窗口中，传输中心、挂起的会话以及当前会话的操作会挤占连接标签空间。远程终端在插件内合并这两组操作，通过已有的窗口 SDK 登记。其他应用独立决定顶栏的组织方式。

会话宽度低于[宽布局起点](../../plugins/workspace/src/shared/layout-types.ts)时，常规操作进入「更多操作」。连接状态有独立的提示交互，保留直接入口。新增标签、窗口控制和底部导航保持原有交互。窗口变宽后恢复独立按钮。仅高度不足时，面板可以使用紧凑布局，顶栏仍能展开。

## 取舍与复审

窄窗口中的低频操作多一次点击，当前连接名称获得更多显示空间。菜单随活动会话、编辑状态和可选文件服务变化，隐藏的会话不保留操作入口。检查[窗口和会话操作](../../plugins/workspace/src/browser/presentation/use-presentation.ts)、[边界宽度和服务撤销测试](../../plugins/workspace/tests/workspace-layout.test.mjs)及[手机触控测试](../../plugins/workspace/tests/browser.mjs)。
