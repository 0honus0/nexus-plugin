# 公共界面

公共界面是纯浏览器扩展，提供卡片、页签、组合框、虚拟网格、列表样式、焦点恢复和局部缩放。扩展没有应用入口、业务插件依赖或持久化配置。主题和基础控件由本体提供。构建工具自动声明扩展样式，由本体随插件加载和清理。

## 接入服务

在清单的 `nexus.dependsOn` 中声明 `"@nexus-terminal/ui": "~0.0.1"`，通过 `@nexus-terminal/ui/ui-api` 导入[公开类型](src/browser/ui-api.ts)。在 `activate` 期间登记服务绑定。

```ts
import type { CatalogUiApi } from '@nexus-terminal/ui/ui-api';
import { nextTick, shallowRef } from 'vue';

const ui = shallowRef<CatalogUiApi>();
context.use({ ui: ['@nexus-terminal/ui', 'catalog'] }, (scope) => {
	scope.signal.throwIfAborted();
	scope.signal.addEventListener(
		'abort',
		() => {
			ui.value = undefined;
		},
		{ once: true },
	);
	scope.onDispose(() => nextTick());
	ui.value = scope.plugin.ui;
});
```

仅在绑定有效时挂载依赖它的视图，将 `ui.value` 通过属性或 Vue 依赖注入传给子组件。绑定撤销时清空引用，等待 Vue 卸载视图，重新绑定后再挂载。嵌入其他应用的面板和独立窗口都由提供视图的插件注入自己的服务。

## 卡片与页签

在组件的 `setup` 中通过 `const UiCard = ui.getUiCard()` 和 `const UiTabs = ui.getUiTabs()` 取得原始 Vue 组件定义。每次挂载使用当前绑定，避免 Vue 在卸载时读取已撤销的服务代理。

`UiCard` 使用 `title` 和可选的 `description` 展示内容。主按钮触发 `select`，可通过 `actionLabel` 指定无障碍名称。正文支持选择复制，`actions` 和 `footer` 插槽的操作独立于主按钮。`--ui-card-icon-size` 调整 `icon` 属性提供的图标，使用 `#icon` 时尺寸由插槽指定。

`UiTabs` 使用 `label`、`options` 和 `v-model` 或 `defaultValue`，面板插槽名与选项的 `value` 一致。选中的 `tabs-trigger` 和 `tabs-panel` 带有 `data-ui-active`。`stableHeight` 保留非活动面板并共同占位，此时 `tabs-panels` 带有 `data-stable`。卡片与页签都支持轻触、鼠标和键盘操作。

| 控件     | 公开部件                                                                                                                                               |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `UiCard` | `card-main`、`card-icon`、`card-body`、`card-title`、`card-title-line`、`card-title-end`、`card-description`、`card-tags`、`card-side`、`card-actions` |
| `UiTabs` | `tabs-list`、`tabs-icon`、`tabs-trigger`、`tabs-panels`、`tabs-panel`                                                                                  |

## 组合框

在服务绑定有效的视图中调用 `const UiCombobox = ui.getUiCombobox()`。标签、选项和空状态文案由调用方提供。默认按选项的显示名称搜索，使用本体 `--ui-select-*` 和 `--ui-control-*` 主题变量。

```vue
<UiCombobox v-model="selected" :label="t('tags')" :options="options" multiple searchable>
    <template #empty>{{ t('noTags') }}</template>
</UiCombobox>
```

- `options` 中每项有唯一的非空字符串 `value`、显示名称 `label` 和可选的 `disabled`。`v-model` 单选为字符串，多选为字符串数组。调用方负责展示已选标签。通过 `inputId` 和 `describedBy` 关联表单。
- `v-model:query` 绑定输入文本，`v-model:open` 绑定展开状态。业务已筛选候选项时传 `manualFilter`。需要独立保存输入草稿时传 `preserveQuery`。选中时触发 `select(value, event)`，调用 `event.preventDefault()` 可接管选中与关闭时机。
- `option` 和 `actions` 插槽接收 `{ option }`。删除等独立按钮放在 `actions`。可用 `leading`、`trigger` 和 `empty` 定制前缀、触发按钮和空状态。自定义触发器提供单个按钮根节点。
- 弹层优先挂在所属对话框中。`escape` 和 `interactOutside` 提供可取消的事件。`focus()` 将焦点交还输入框。公开部件为 `combobox-field`、`combobox-input`、`combobox-menu`、`combobox-option`。

## 虚拟网格

在绑定有效的视图中调用 `const UiVirtualGrid = ui.getUiVirtualGrid()`。传入滚动容器的模板引用、卡片最小宽度和稳定的条目标识。滚动容器由调用方限制高度并设置 `overflow: auto`。网格可以跟在工具栏后面。

```vue
<div ref="viewport" class="catalog-scroll">
    <UiVirtualGrid :scroll-element="viewport" :items="entries" item-key="id" :min-width="285" :query="query">
        <template #item="{ item }">
            <UiCard :title="item.name" @select="edit(item)" />
        </template>
    </UiVirtualGrid>
</div>
```

- `items` 和 `groups` 二选一。分组使用 `ReadonlyMap<string, readonly T[]>` 的迭代顺序，`ungrouped` 提供空组名的文案，`formatCount` 提供计数格式，`keepOpen` 中的组名始终展开。
- `itemKey` 接受字段名或返回字符串、数字的函数，键在组内唯一。每个 `item` 插槽渲染一张单根卡片。不要将编辑草稿、连接进度等业务状态保存在会随滚动卸载的卡片里。
- `minWidth`、`gap` 使用像素，默认间距为 12。可用 `maxColumns` 限制最大列数。组件测量行高并根据可用宽度调整列数。
- 调用方提供已筛选的条目。`query` 改变后从顶部显示，清除搜索会恢复搜索前的分组折叠状态。其他筛选条件可传 `resetKey`，变化时回到顶部。加载、重试和空状态由调用方提供。

## 列表与焦点

在 Vue 的 setup 中调用 `ui.useCatalogFocus(view.signal)`，给列表根节点设置 `ref="catalogRoot"`。搜索框、添加和重试入口分别使用 `data-catalog-focus="search"`、`"add"`、`"retry"`。打开对话框前调用 `rememberOpener()`，关闭时调用 `onDialogCloseFocus()`。重试和删除分别通过 `retry(event, read)` 与 `afterDelete(read)` 等待列表更新。用户已转移焦点或视图已关闭时停止恢复。

公共样式使用 `plugin-catalog` 及其 `__header`、`__search`、`__tools`、`__actions`、`__list`、`__empty`、`__card` 类。卡片通过 `--catalog-card-tone` 调整强调色。业务专用配色、数据和事件归调用方。

## 局部缩放

在视图的 `setup` 中调用 `ui.useInputScale({ target, value, min, max, step, precision })`。其中 `target` 指向当前元素，`value` 是由调用方持有的缩放数值引用。仅处理尚未消费的 Ctrl 加滚轮事件，普通滚动交给视图。`enabled` 控制是否启用，嵌入终端可用 `capture` 优先处理本地字号。返回的 `setScale` 会限制范围、精度并在数值变化时通知 `onChange`。

双指缩放通过 `ui.usePinchZoom(target, scale.beginPinch, scale.pinch)` 接入，其中 `scale` 为上述返回值，`target` 为元素引用。预览可自定义开始回调和距离比例回调，以保留图像适配等业务规则。只接管两个触点都从当前元素或其子节点开始的双指手势，单指滚动和点击沿用浏览器行为。更换目标、触控结束或取消时重置手势，视图卸载时移除监听器。

## 验证

在插件仓库根目录运行 `pnpm test:ui` 验证组件和服务生命周期，运行 `pnpm exec tsx --test scripts/browser-gestures.test.mjs` 验证滚轮、双指手势和监听清理。
