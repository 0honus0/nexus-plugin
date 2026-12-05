# 连接空间

在一个窗口操作 SSH 终端、服务器状态、文件面板和快捷指令。依赖 [认证管理](../credentials/README.md)、[连接管理](../connections/README.md)、[Remote Tools](../remote-tools/README.md) 和 [文件管理器](../file-manager/README.md)。

## 设计

- 后端持有 SSH 与 PTY 会话。浏览器的 xterm.js 通过 WebSocket 接入，浏览器通道断开时可重新接入原有 Shell，SSH 断开时由会话服务按重连流程重新拨号。 [会话服务](src/node/workspace-service.ts)
- 文件面板使用 `FileManagerApi.bindWindow`，首次显示时由文件管理器为同一个连接档案独立建立 SSH/SFTP 会话，复用代理、跳板和已保存的主机指纹。关闭终端前查询文件管理器的待完成操作，终端和文件会话各自处理断线与关闭。
- Remote Tools 提供状态采集和 Shell 的当前目录能力，终端可切换到文件管理器收藏的目录。

## 功能

- 在多个终端标签间切换，调整面板布局、终端外观和字体，运行快捷指令。触屏可用移动键盘操作终端。
- 终端获得焦点时，用 `Ctrl/Cmd+F` 搜索当前标签的滚屏输出。`↑`、`↓` 和 `Ctrl+R` 由远端 Shell 按自身历史配置处理。
- 标记留存的会话可挂起，重新打开或手机回到前台时可接回原有 Shell。支持重命名、分页阅读和导出留存输出，每个标记会话在服务进程中最多保留最近 4 MiB。
