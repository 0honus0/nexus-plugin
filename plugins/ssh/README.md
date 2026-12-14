# SSH

该插件是 Rust 动态库，通过 Nexus 原生 ABI 提供内部 RPC。SSH 由 `russh` 实现，SFTP 由 `russh-sftp` 实现。每个插件实例拥有独立的 Tokio 运行时，停用时中止未完成的通道请求，释放连接和后台任务。连接管理器持有连接配置和已确认的主机指纹，SSH 插件持有实际连接。插件没有公开 HTTP 入口。连接和终端句柄只存在于进程内，消费者应在会话结束或自身停用时调用关闭方法。

## 停用与复用

同一版本的两份动态库轮换时，每份映射只服务一个实例。停用会取消建连任务，先关闭目标连接及其会话，再关闭它持有的跳板。宿主清空在途调用后执行关闭和重置。SDK 每次关闭后只接受一次重置。若 `plugin.stop` 已完成清理，重置会直接确认结果。若未收到 `plugin.stop`，重置会执行相同清理。仅当会话清理完成、Tokio 工作线程及阻塞任务全部退出后，映射才可重新初始化。下一次 RPC 创建新的运行时，旧连接句柄和任务编号失效。

停用总等待预算为 5 秒，其中连接清理最多 4 秒，线程退出最多 2 秒。超时、停机线程异常或实例锁中毒时，该映射永久退出轮换。已开始的阻塞任务可能稍后才会退出，宿主不会卸载仍在运行的代码。

## 连接与资源

- `key.validate` 校验单个私钥，可提供口令，返回公钥类型与指纹。支持 OpenSSH 和 PEM，包括加密 PKCS#8。
- `ssh.connect` 接收主机、端口、用户名和密码或私钥。受理后立即返回 202 和 `{"job":"…"}`。用该对象调用 `ssh.connect.poll`，等待期间返回相同的 202 和任务标识。成功时返回 200、`handle`、`username`、`fingerprint` 和 `latencyMs`。连接管理器根据已保存的指纹或用户确认结果选定唯一的 `hostKeyFingerprint`。SSH 不接收历史指纹字段。缺少目标指纹或指纹不符时，插件在用户认证前中断握手，返回 409、`SSH_HOST_KEY_REJECTED` 和观察到的 SHA-256 指纹。由连接管理器完成用户确认后再发起连接。
- 可在最终目标的 `ssh.connect` 请求中传入 `"terminal":{"term":"xterm-256color","cols":80,"rows":24}`。终端类型为 1 到 128 字节，不含回车、换行或空字符，行列数各为 1 到 4096。认证通过后，后台任务继续申请 PTY 并启动 Shell，两次请求都被接受才会在成功响应中额外返回 `shell`。未提供 `terminal` 时只建立连接。已有连接仍可单独调用 `shell.open`。
- 建连任务独立执行，不占用其他会话的 RPC。建连总限时 20 秒，包含可选的 PTY 和 Shell 请求，最终结果只领取一次，完成后 30 秒仍未领取会自动释放连接和终端。用同一任务标识调用 `ssh.connect.close` 可取消建连或丢弃待领结果，重复调用安全，已领取的连接不受影响。停用插件时一并取消所有待处理任务。
- 直连、SOCKS5（`socks5`）、HTTP CONNECT（`http-connect`）和 SSH 跳板共用主机校验。跳板使用上游 SSH 句柄，`ownJump` 为真时，在成功领取新连接后由新连接负责关闭上游。建连失败、取消或未领取时调用方仍负责关闭上游。上游关闭会取消依赖它的建连任务。
- `ssh.state` 返回连接状态及初始建连耗时。调用 `ssh.close` 关闭该连接下的通道，重复关闭安全。卸载时关闭所有剩余连接。
- 等待远端确认通道时取消或超时，连接会接管这次等待。若远端稍后确认，插件立即关闭该通道，不启动子系统或执行命令。等待期间，同一连接上同类通道的新建请求会快速失败，避免积压。文件、终端、远端命令和跳板分别管理，已有通道仍可使用。关闭连接会中止剩余等待。
- `shell.open` 在指定连接上建立 PTY。`shell.input` 和 `shell.poll` 以 Base64 传输字节，轮询立即返回。输出队列有界，暂停读取时向远端施加背压。`shell.resize` 更新窗口尺寸，`shell.close` 关闭单个终端。
- 同一连接上的 `sftp.*` 请求复用按需打开的 SFTP 通道。支持目录、搜索、元数据、分块读写、权限、改名与删除。单块至多 512 KiB。覆盖改名要求远端支持 OpenSSH 的 POSIX 原子改名扩展。`sftp.close` 只关闭文件通道。
- `status.poll` 按需启动单个 Linux 状态采样任务。等待期间返回 202，完成后返回原始数据 `sample` 和采集完成时间 `timestamp`（Unix 毫秒）。采样超时为 3 秒。采样不可用时返回 `SSH_STATUS_UNAVAILABLE`。`status.close` 取消进行中的采样或丢弃未取回的结果，保留 SSH 连接。

## 文件与跨服务器直传

- `sftp.list` 每次遍历由调用方生成独立的 `cursor`，在原连接上从 `offset=0` 开始。SSH 读取一次目录，按文件名排序，返回 `path`、`entries` 和 `truncated`。续页使用同一游标和累计已读条目数。每页最多 1000 条并受消息字节预算限制。后续变更在新遍历中可见。末页、读取错误或连接关闭时释放剩余条目。中途取消使用 `sftp.list.close` 并传入 `handle` 和 `cursor`。链接通过 `sftp.readlink` 读取原始指向，`sftp.symlink` 按 `path` 与 `target` 原样建立。
- `sftp.stage.path` 接收连接 `handle`、目标目录绝对路径 `path` 和用途 `kind`（`copy` 或 `upload`），返回目录内的候选 `path`。生成路径不会创建文件或登记清理权。首个独占写入、目录创建或符号链接创建设置 `stage: true`。只有实际创建成功或直传完成后才在所属连接登记。发布后注销，`sftp.stage.close` 仅按连接清理已登记的路径。
- SFTP 续写只打开已有文件，通过打开的句柄确认文件长度等于写入偏移。普通 SFTP 和 PTY 请求超时只取消对应通道。写入结果不确定时调用方应核对远端状态，禁止自动重放。
- `transfer.start` 接收已连接的源 `handle`、目标 `targetHandle`、`method`（`local`、`auto`、`rsync`、`scp`）、源文件或目录绝对路径 `path` 和目标暂存路径 `destination`（使用 `sftp.stage.path` 的 `copy` 结果）。通过 `transfer.poll` 查询任务状态、方式和字节进度，通过 `transfer.close` 取消或回收。最终发布和移动由文件管理器控制。
- 同机复制使用内部方式 `local`，两个句柄必须相同。插件在该连接上调用 `cp -a`，支持经代理或跳板连接的服务器。单文件进度取暂存大小，目录不额外递归统计。
- 跨机直传要求源机已独立具备目标机公钥登录权限。主机名、端口、用户和公钥来自已认证目标连接。源机 OpenSSH 使用独立的临时主机公钥记录，严格验证目标，禁用代理转发、登录代理与交互式认证。插件不向源机交付目标密码或私钥。目标使用代理或跳板时直接返回 `unavailable`。
- 自动方式先在两端检查 rsync，源机使用 `rsync -s -W`。目录整树复制时保留链接、权限和修改时间，工具支持时从 `--info=progress2` 读取字节进度。设备节点不在支持范围内。普通文件也可使用支持 `-O` 的 OpenSSH SCP 和目标端 scp。预检核实源机可访问本次目标临时目录。只有明确未派发文件传输且清理成功的 `unavailable` 才允许切换 SFTP。命令已派发后不自动换方式。文件传输没有固定总时长。
- 成功需要命令正常退出、源类型与修改时间保持一致、暂存类型匹配，并完成临时目录清理。普通文件还会校验源和暂存大小。该检查不提供原子快照。若取消与完成同时发生，`transfer.close` 返回 `copied` 时调用方仍拥有暂存文件。无法确认命令或清理结果时返回 `OPERATION_OUTCOME_UNKNOWN`，应先核对两端文件。

## 远端归档

插件支持 ZIP、tar.gz 和 tar.bz2。创建归档时用标准输入分批发送同一目录内的路径清单，文件内容留在远端。创建 ZIP 需要 Info-ZIP 的 `zip` 和 `unzip`，解压 ZIP 只需要 `unzip`。TAR 需要 GNU tar 及 gzip 或 bzip2。解压前使用 GNU cp 创建私有快照。加密 ZIP 通过独立 PTY 交付密码，用 `stty` 和 `dd` 确认已关闭终端回显，密码不进入命令参数。工具缺失或目标仅支持 SFTP 时返回 `SSH_ARCHIVE_TOOL_MISSING`。

`archive.create` 或 `archive.extract` 返回连接内任务标识 `job`。后续分批路径经 `archive.append` 追加。`archive.poll` 返回同一 `job` 和进度 `bytes`，等待时带 `pending: true`，准备就绪时带 `executed: true`、暂存目录 `stage` 和其中的产物路径 `artifact`。产物是压缩文件或解压根目录。取消与发布后清理均调用 `archive.job.close`，仅接收 `handle` 和 `job`，收到 `pending: true` 时继续查询关闭结果。重复关闭安全。

解压前检查条目并拒绝越界路径、链接、特殊文件与重名条目。remote-tools 经 SFTP 检查暂存目录和目标冲突，发布完成后通知 SSH 清理。GNU tar 通过记录检查点报告进度。正常压缩和解压不受交接计时影响。最后通知远端释放后，最多等待 15 秒确认退出。逾时按结果未知处理，任务关闭时不重放写入。

## 验证

在该目录执行以下命令。

```sh
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --locked --release --target x86_64-unknown-linux-gnu
```

构建产物是 `libnexus_ssh.so`。打包脚本把它写入插件包的 `native/backend.so`。主机侧无需安装 OpenSSH 客户端或动态链接 libssh。跨服务器直传和远端归档需要相应的远端工具。

连接测试使用本机回环地址和临时密钥，覆盖建连轮询、握手暂停与取消、超时及未领取结果回收、取消或超时后迟到的 SFTP 和跳板通道、未授信主机、密码与密钥登录、跳板、代理、PTY 及状态采样。SFTP 测试可使用本机的 `sftp-server` 子进程和临时目录，归档测试使用可用的本机归档工具。宿主集成测试的隔离服务位于 `tests/host/testdata/ssh/`。
