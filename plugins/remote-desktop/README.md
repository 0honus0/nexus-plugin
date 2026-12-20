# 远程桌面

从连接管理选择 RDP 或 VNC 档案。通过桌面工具按需加载客户端，使用网关模式时需在服务端配置网关。

连接选择页直接依赖 `@nexus-terminal/ui`，使用[公共虚拟网格](../ui/README.md#虚拟网格)显示 RDP 和 VNC 档案，每行最多三张卡片。协议、证书和连接操作由远程桌面处理。

连接选择页在窗口和全屏下均使用本体的模糊壁纸和主题。连接成功后，远程画面使用独立底色。桌面插件自行维护连接选择、证书确认和远程画布交互，通过连接与凭据服务获取业务能力，通过基础工具处理地址和分组。

选中档案后，浏览器将当时的版本号作为 `expectedUpdatedAt` 随连接请求提交。服务端在读取该档案时核对版本，若有变更则在探测或连接前返回 409；未传版本号的请求仍使用当前档案。等待接入或核对证书时若档案更新，需要重新选择。

已有会话显示建立连接时的名称、协议和实际使用的客户端。编辑连接档案不会切换正在使用的桌面；断开后再次选择连接，才会使用更新后的档案。

RDP 必须关联密码凭据，VNC 可以连接允许无密码访问的服务器。主动连接时缺少必需凭据或已选凭据失效，可在当前窗口补全认证。保存后继续连接一次，取消则返回原列表。Guacamole 模式由独立的 guacd 进程连接目标。网关状态查询最多等待 5 秒，超时或失败时可在连接方式下方重试，原生模式始终可选。

触屏控制栏可在顶部和底部之间切换。双指捏合或张开在本地缩放画面，双指平移滚动远端内容，双指轻点发送右键。在「更多」中选「适应屏幕」恢复原比例，也可切换全屏、打开剪贴板或断开连接。打开键盘后，常用键与特殊键共用一行，可横向滚动。输入期间的临时窗口尺寸不用于更新会话偏好。

窗口关闭或依赖停用时会取消待处理的探测，丢弃迟到的证书或票据。服务端仍按票据有效期回收未使用的票据。

## 服务依赖

[桌面工具](../desktop-tools/README.md) 注册 `desktop` 服务。应用通过 `ctx.use` 绑定服务，在 `connect` 的挂载回调中接收画面和输入控件。窗口关闭、重连和依赖撤销均中止当前尝试。协议库、WASM、网关配置、证书记录和 WebSocket 归桌面工具。

## 本地验证

运行 `pnpm --dir ../host build:frontend` 并构建本地插件目录后，在插件仓库根目录，使用 Playwright Chromium 与 OpenSSL 运行浏览器联调。将环境变量指向 `scripts/package-all.sh` 的本地输出文件。

```sh
pnpm exec tsx --test plugins/desktop-tools/tests/*.test.mjs
NEXUS_TEST_CATALOG=/path/to/catalog.json node plugins/remote-desktop/tests/browser.mjs
```

该测试启动独立宿主和回环协议服务，验证市场安装、noVNC 像素显示、Guacamole 握手与 IronRDP 证书确认。回环 VNC 服务核对鼠标点击的按下和抬起、缩放后坐标、方向键及文本剪贴板双向传输。主动断开时分别检查浏览器 WebSocket 和 VNC 连接释放。默认 RDP 测试验证窗口变化后重新测量显示尺寸，并检查 TLS 连接内的首个 CredSSP 消息。也可指定 `NEXUS_TEST_HOST` 使用已构建的宿主。

默认用模拟网关验证握手。若要使用真实 guacd，在仅含回环接口的隔离网络中启动独立 guacd，并在同一网络中运行下列命令。不要接入生产网关。此项验证通过 guacd 连接本地 VNC 夹具，检查相同的键鼠和剪贴板动作。部分 guacd 工作进程会等到自身空闲超时才释放 VNC 连接。

```sh
NEXUS_TEST_GUACD_PORT=4822 NEXUS_TEST_CATALOG=/path/to/catalog.json node plugins/remote-desktop/tests/browser.mjs
```

浏览器测试另在 320 CSS px 宽度下检查缺少认证时仅在原窗口打开编辑器，取消后仍可选择目标。证书弹窗需无横向溢出且单次信任按钮可见。

### 隔离的 RDP 完整会话

Linux 下可在独立网络命名空间运行 FreeRDP 3 服务和 Xvfb。Debian 测试机需安装 `freerdp3-shadow-x11`、`winpr3-utils`、`python3-xlib`、`xvfb`、`xauth`、`iproute2`、OpenSSL 和 Playwright Chromium。先构建带前端的原生宿主和本地插件包，运行时需要创建网络命名空间的权限。

```sh
export NEXUS_TEST_CATALOG="$PWD/dist/native/catalog.json"
export NEXUS_TEST_HOST="$PWD/../host/dist/nexus"
unshare --net --mount --propagation private bash plugins/remote-desktop/tests/rdp-session.sh
```

测试使用独立的临时账户和虚拟显示器，通过 Nexus 市场加载插件，执行证书确认与 NLA 登录。浏览器验证首帧为蓝色，点击和键盘输入使对端窗口依次变绿、变红，最后断开。测试结束后清理临时数据。微软 Windows 桌面、RDP 文件和文本剪贴板、通过 guacd 连接 RDP 仍需另做验证。
