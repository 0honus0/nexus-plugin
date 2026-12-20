import type { Component } from 'vue';
import type { UiButtonTone } from 'nexus-terminal/browser/ui';

export interface UiTab {
	value: string;
	label: string;
	disabled?: boolean;
	icon?: Component;
}

export interface UiTabsProps {
	options: readonly UiTab[];
	label: string;
	defaultValue?: string;
	/** 共同占位避免切换跳高；隐藏页不参与焦点和交互。 */ stableHeight?: boolean;
}

/** 通用条目卡片：主区域可点击；标签、右上标记和右下操作由插槽提供，不推导业务状态。 */
export interface UiCardProps {
	title: string;
	/** 主操作的无障碍名称；省略时由卡片内容生成。 */
	actionLabel?: string;
	description?: string;
	icon?: Component;
	tone?: UiButtonTone;
	disabled?: boolean;
}

export interface UiComboboxOption {
	value: string;
	label: string;
	disabled?: boolean;
}

export interface UiComboboxProps {
	options: readonly UiComboboxOption[];
	label: string;
	triggerLabel?: string;
	inputId?: string;
	describedBy?: string;
	placeholder?: string;
	maxlength?: number;
	multiple?: boolean;
	searchable?: boolean;
	disabled?: boolean;
	busy?: boolean;
	openOnFocus?: boolean;
	/** 调用方已按业务规则筛选选项。 */
	manualFilter?: boolean;
	/** 保留自行管理的输入草稿，选中或失焦时不回填选项标签。 */
	preserveQuery?: boolean;
}
