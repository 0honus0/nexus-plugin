# Remote Tools

通过 SSH 提供命令执行、服务器状态、归档与原生文件复制。依赖 [SSH](../ssh/README.md)。

## 设计

调用方将现有的可信 SSH 连接与依赖作用域传给 `remoteTools.bind`。绑定负责释放自己打开的通道和操作，调用方继续负责 SSH 连接。 [服务契约](src/node/remote-tools-contract.ts)

## 功能

- 执行远端命令，探测可用工具，从 Linux `procfs` 和 `df` 采集服务器状态。
- 在交互式 Shell 的提示符处识别和切换当前目录。
- 压缩与解压远端目录，将原生复制结果交给调用方的临时目录。调用方决定如何提交、重试或清理这次传输。
