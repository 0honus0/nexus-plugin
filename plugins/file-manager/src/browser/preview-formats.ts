import type { ReadTextOptions } from '../shared/workspace-text-types.js';

const MiB = 1024 * 1024;
const textLimit = 16 * MiB;
const imageTypes = new Map([
	['png', 'image/png'],
	['jpg', 'image/jpeg'],
	['jpeg', 'image/jpeg'],
	['gif', 'image/gif'],
	['webp', 'image/webp'],
	['bmp', 'image/bmp'],
	['ico', 'image/x-icon'],
	['avif', 'image/avif'],
]);
const languages: Readonly<Record<string, string>> = {
	bat: 'bat',
	c: 'cpp',
	cc: 'cpp',
	cxx: 'cpp',
	cmd: 'bat',
	conf: 'ini',
	cpp: 'cpp',
	cs: 'csharp',
	css: 'css',
	dockerfile: 'dockerfile',
	go: 'go',
	h: 'cpp',
	hpp: 'cpp',
	html: 'html',
	htm: 'html',
	ini: 'ini',
	java: 'java',
	js: 'javascript',
	mjs: 'javascript',
	cjs: 'javascript',
	jsx: 'javascript',
	json: 'json',
	less: 'less',
	php: 'php',
	py: 'python',
	rb: 'ruby',
	rs: 'rust',
	scss: 'scss',
	sh: 'shell',
	bash: 'shell',
	zsh: 'shell',
	sql: 'sql',
	ts: 'typescript',
	mts: 'typescript',
	tsx: 'typescript',
	xml: 'xml',
	yaml: 'yaml',
	yml: 'yaml',
};
const gbExtensions = new Set(['gbk', 'gb2312', 'gb18030']);

export type PreviewFormat =
	| {
			kind: 'text' | 'markdown' | 'csv';
			maxBytes: number;
			language: string;
			encodingHint?: ReadTextOptions['fallback'];
	  }
	| { kind: 'image' | 'pdf'; maxBytes: number; mime: string }
	| { kind: 'docx'; maxBytes: number }
	| { kind: 'spreadsheet'; maxBytes: number; extension: 'xls' | 'xlsx' };

export function previewFormat(name: string): PreviewFormat {
	const normalized = name.toLowerCase();
	const dot = normalized.lastIndexOf('.');
	const extension = dot > 0 ? normalized.slice(dot + 1) : '';
	const mime = imageTypes.get(extension);
	if (mime) return { kind: 'image', maxBytes: 16 * MiB, mime };
	if (extension === 'pdf') return { kind: 'pdf', maxBytes: 20 * MiB, mime: 'application/pdf' };
	if (extension === 'docx') return { kind: 'docx', maxBytes: 20 * MiB };
	if (extension === 'xls' || extension === 'xlsx') return { kind: 'spreadsheet', maxBytes: 10 * MiB, extension };
	if (extension === 'md' || extension === 'markdown')
		return { kind: 'markdown', maxBytes: textLimit, language: 'markdown' };
	if (extension === 'csv' || extension === 'tsv') return { kind: 'csv', maxBytes: textLimit, language: 'text' };
	if (gbExtensions.has(extension))
		return {
			kind: 'text',
			maxBytes: textLimit,
			language: 'text',
			encodingHint: extension === 'gb18030' ? 'gb18030' : 'gbk',
		};
	return {
		kind: 'text',
		maxBytes: textLimit,
		language:
			normalized === 'dockerfile'
				? 'dockerfile'
				: Object.hasOwn(languages, extension)
					? languages[extension]
					: 'text',
	};
}
