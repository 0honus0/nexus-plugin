// Run from plugin/ with node plugins/workspace/tests/terminal-recovery.mjs.
// Requires Python 3.11+, Bash, Vim, tmux and Playwright Chromium.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { build } from 'vite';

const capture = fileURLToPath(new URL('./terminal-recovery-pty.py', import.meta.url));
const pty = JSON.parse(execFileSync('python3', [capture], { timeout: 45000, encoding: 'utf8' }));
const [{ output }] = await build({
	configFile: false,
	logLevel: 'error',
	build: {
		lib: {
			entry: fileURLToPath(new URL('./terminal-recovery-browser.mjs', import.meta.url)),
			name: 'recovery',
			formats: ['iife'],
		},
		rolldownOptions: { output: { codeSplitting: false } },
		write: false,
	},
});
const bundle = output.find((item) => item.type === 'chunk' && item.isEntry);
const browser = await chromium.launch();
const pageErrors = [];

function frame(data, cols = 80, rows = 24) {
	return { cols, rows, data };
}

async function device(mobile) {
	const context = await browser.newContext({
		viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
		isMobile: mobile,
		hasTouch: mobile,
	});
	const page = await context.newPage();
	page.on('pageerror', (error) => pageErrors.push(error.message));
	await page.addStyleTag({ path: fileURLToPath(import.meta.resolve('@xterm/xterm/css/xterm.css')) });
	await page.addScriptTag({ content: bundle.code });

	return page;
}

const history = Array.from({ length: 80 }, (_, n) => 'row ' + n + '\r\n').join('');
const cases = [
	{
		name: 'prompt with ANSI styling and Chinese wide cells',
		base: pty.prompt,
		input: '欢迎 世界',
		text: '测试@local λ 欢迎 世界',
		style: true,
	},
	{
		name: 'scrollback and split control sequences across incremental frames',
		base: history,
		tail: [frame('中文\x1b[3;'), frame('2H标记\x1b]0;窗口'), frame('标题\x1b'), frame('\\')],
		input: '续写',
		text: '标记续写',
		history: true,
	},
	{
		name: 'reflow wide characters from desktop to narrow, then wider than the original',
		base: history + '甲乙丙丁'.repeat(22) + '\r\n',
		tail: [frame('输出'.repeat(18), 40, 19), frame('\r\n重新调整', 112, 28)],
		input: '完成',
		text: '重新调整完成',
		history: true,
	},
	{
		name: 'split OSC and DCS terminators in replay followed by a CSI in live data',
		base: 'shell> ',
		tail: [frame('\x1b]0;新标题\x1b'), frame('\\\x1bPqignored'), frame('\x1b\\\x1b[4;')],
		input: '7H控制结束',
		text: '控制结束',
	},
	{
		name: 'normal screen with last column pending soft wrap',
		base: '测'.repeat(40),
		input: '换行后',
		text: '换行后',
	},
	{
		name: 'origin mode preserves the cursor with default margins',
		base: '\x1b[?6h\x1b[6;2H测试',
		input: '输入',
		text: '测试输入',
	},
	{
		name: 'paste, cursor, keypad, mouse, wrapping, insert and focus modes',
		base: 'line\x1b[?2004h\x1b[?1h\x1b=\x1b[?1002h\x1b[?7l\x1b[?45h\x1b[?1004h\x1b[4h',
		input: '\r\n模式',
		text: '模式',
		modes: true,
	},
	{
		name: 'alternate screen retained while a resize and output arrive offline',
		base: history + '\x1b[?1049h\x1b[H\x1b[2J编辑',
		tail: [frame('\x1b[4;5H标题', 47, 16), frame('缩小', 47, 16)],
		input: '继续',
		text: '标题缩小继续',
		alternate: true,
	},
	{
		name: 'return from alternate screen to retained shell',
		base: history + '\x1b[?1049h\x1b[Hfull screen',
		tail: [frame('\x1b[?1049l')],
		input: '回到主屏',
		text: '回到主屏',
		history: true,
	},
	{
		name: 'Vim on a live PTY, additional typing before resume',
		base: pty.prompt + pty.editing,
		tail: [frame(pty.typed)],
		text: 'VIM_READY 中文 APPEND',
		alternate: true,
	},
	{
		name: 'Vim resizes while detached and exits to the original shell',
		base: pty.prompt + pty.editing,
		tail: [frame(pty.typed), frame(pty.resized, 47, 16)],
		input: pty.exited,
		text: '测试@local λ',
	},
	{
		name: 'tmux live session after output during suspension',
		base: pty.started,
		tail: [frame(pty.marked)],
		text: 'TUI_保留',
		alternate: true,
	},
	{
		name: 'tmux detach releases the alternate screen',
		base: pty.started + pty.marked,
		tail: [frame(pty.detached)],
		text: 'detached',
	},
	{
		name: 'new tmux client reattaches through a different PTY',
		base: pty.attached,
		tail: [frame(pty.more)],
		text: 'TUI_again',
		alternate: true,
	},
];

async function verify(desktop, mobile, fixture) {
	const { base, tail = [], input = '', alternate = false } = fixture;
	await desktop.evaluate(() => window.recovery.start(80, 24));
	await desktop.evaluate((frames) => window.recovery.play(frames), [frame(base)]);
	const snapshot = await desktop.evaluate(() => window.recovery.checkpoint());
	assert.equal(typeof snapshot.data, 'string', 'checkpoint unavailable');
	await desktop.evaluate((frames) => window.recovery.play(frames), tail);
	await mobile.evaluate(() => window.recovery.start(40, 19));
	const message = {
		type: 'snapshot',
		attachmentId: randomUUID(),
		generation: 3,
		closed: false,
		incomplete: false,
		offset: Buffer.byteLength(base + tail.map((f) => f.data).join('')),
		...snapshot,
		tail,
	};
	await mobile.evaluate((data) => window.recovery.resume(data), message);

	const reference = () => desktop.evaluate(() => window.recovery.inspect());

	const restored = () => mobile.evaluate(() => window.recovery.inspect());

	assert.deepEqual(await restored(), await reference());
	if (input) {
		const { cols, rows } = tail.at(-1) ?? snapshot;
		await desktop.evaluate((frames) => window.recovery.play(frames), [frame(input, cols, rows)]);
		await mobile.evaluate((text) => window.recovery.receive(text), input);
	}
	const state = await restored();
	assert.deepEqual(state, await reference());
	assert.equal(state.type, alternate ? 'alternate' : 'normal');
	const active = state.alternate ?? state.normal;
	assert.ok(
		active.lines.some((line) => line.includes(fixture.text)),
		fixture.text,
	);
	if (fixture.style) {
		assert.deepEqual(await mobile.evaluate(() => window.recovery.promptStyle()), [6, true, 2, '测']);
	}
	if (fixture.history) assert.ok(state.normal.history > 0);
	if (fixture.modes) {
		assert.equal(state.modes.bracketedPasteMode, true);
		assert.equal(state.modes.applicationCursorKeysMode, true);
		assert.equal(state.modes.applicationKeypadMode, true);
		assert.equal(state.modes.mouseTrackingMode, 'drag');
		assert.equal(state.modes.wraparoundMode, false);
		assert.equal(state.modes.reverseWraparoundMode, true);
		assert.equal(state.modes.sendFocusMode, true);
		assert.equal(state.modes.insertMode, true);
	}
	if (base === pty.attached) assert.ok(active.lines.some((line) => line.includes('TUI_保留')));
}

if (pty.zsh) {
	cases.push({
		name: 'Zsh prompt with ANSI styling and Chinese wide cells',
		base: pty.zsh,
		input: '欢迎 世界',
		text: '测试@local λ 欢迎 世界',
		style: true,
	});
}

try {
	const desktop = await device(false);
	const mobile = await device(true);
	const failures = [];
	for (const fixture of cases) {
		try {
			await verify(desktop, mobile, fixture);
			console.log('PASS', fixture.name);
		} catch (error) {
			failures.push(fixture.name);
			console.error('FAIL', fixture.name, error.message.slice(0, 1500));
		}
	}
	assert.deepEqual(failures, []);
	await mobile.evaluate(() => window.recovery.start(40, 19));
	const { obsolete, settled, state } = await mobile.evaluate(() => window.recovery.interrupted());
	assert.equal(obsolete, 0);
	assert.equal(settled, true);
	assert.deepEqual(state.normal.lines.filter(Boolean), ['fresh', '尾部', '重放即时输出']);
	assert.deepEqual([state.cols, state.rows], [51, 18]);
	console.log('PASS superseded snapshot, interrupted OSC, concurrent output and ordered resizes');

	await desktop.evaluate(() => window.recovery.start(80, 24));
	const attachmentId = randomUUID();
	const submitted = await desktop.evaluate((id) => window.recovery.scheduled(id), attachmentId);
	assert.equal(submitted.length, 1);
	const [first] = submitted;
	assert.equal(first.type, 'checkpoint');
	assert.equal(first.attachmentId, attachmentId);
	assert.equal(first.generation, 3);
	assert.equal(first.offset, 7 + Buffer.byteLength('终端 A'));
	assert.ok(first.data.includes('终端 A'));
	assert.deepEqual(pageErrors, []);
	console.log('PASS scheduled checkpoint, UTF-8 byte offset and cancellation on disconnect');
} finally {
	await browser.close();
}
