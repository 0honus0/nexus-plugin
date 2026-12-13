export const interactionMessages = {
	zh: {
		title: '终端文本操作',
		reviewCopy: '查看复制请求',
		confirmCopy: '将远端文本复制到本机剪贴板？',
		copyOnce: '复制一次',
		dismissCopy: '忽略复制请求',
		copy: '复制选中内容',
		paste: '粘贴',
		all: '全选',
		close: '取消选择',
		start: '调整选区起点',
		end: '调整选区终点',
	},
	en: {
		title: 'Terminal text actions',
		reviewCopy: 'Review copy request',
		confirmCopy: 'Copy remote text to your clipboard?',
		copyOnce: 'Copy once',
		dismissCopy: 'Dismiss copy request',
		copy: 'Copy selection',
		paste: 'Paste',
		all: 'Select all',
		close: 'Clear selection',
		start: 'Adjust selection start',
		end: 'Adjust selection end',
	},
};

export const interactionErrors = {
	zh: {
		WORKSPACE_CLIPBOARD_WRITE_FAILED: '无法复制，请检查浏览器剪贴板权限。',
		WORKSPACE_CLIPBOARD_READ_FAILED: '无法读取剪贴板，请使用系统粘贴或检查浏览器权限。',
	},
	en: {
		WORKSPACE_CLIPBOARD_WRITE_FAILED: 'Unable to copy. Check browser clipboard permissions.',
		WORKSPACE_CLIPBOARD_READ_FAILED: 'Unable to read the clipboard. Use system paste or check browser permissions.',
	},
};
