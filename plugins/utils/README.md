# 基础工具

纯浏览器扩展，提供无状态的网络地址格式化服务，无业务插件依赖、应用入口或持久化配置。调用方在 `nexus.dependsOn` 中声明 `"@nexus-terminal/utils": "~0.0.1"`，编译时只需要公开的 [NetworkApi 类型](src/browser/network-api.ts)。

```ts
import type {} from '@nexus-terminal/utils/network-api';

context.use({ network: ['@nexus-terminal/utils', 'network'] }, ({ plugin }) => {
	const target = { host: '::1', port: 22 };
	plugin.network.formatHost(target.host); // [::1]
	plugin.network.formatEndpoint(target); // [::1]:22
	plugin.network.formatAddress(target, 'alice'); // { prefix: 'alice@[::1]', address: 'alice@[::1]:22' }
});
```

输入为调用方已校验的主机与端口。格式化保留原文和显式端口，IPv6 地址只补一层方括号。`parseQuickAddress(raw, options)` 解析 SSH 地址和命令行，不执行命令。`groupByTags(items, tagsOf)` 依照调用方提供的标签分组，未分组条目排在末尾。绑定失效时释放服务引用，重新绑定后使用新实例。
