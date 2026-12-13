import xterm from '@xterm/xterm';
import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { effectScope, ref } from 'vue';
import { useRemoteClipboard } from '../src/browser/terminal/remote-clipboard.ts';

let enabled, clipboard, report, read, write;

const payload = (value) => 'c;' + Buffer.from(value).toString('base64');

beforeEach((t) => {
	const scope = effectScope();
	enabled = ref(true);
	report = t.mock.fn();
	read = t.mock.fn();
	write = t.mock.fn(async () => {});
	navigator.clipboard = { readText: read, writeText: write };
	clipboard = scope.run(() => useRemoteClipboard(() => enabled.value, report));
	t.after(() => {
		scope.stop();
		delete navigator.clipboard;
		assert.equal(read.mock.callCount(), 0);
	});
});

test('OSC 52 queries, other targets, clears, invalid UTF-8, control bytes and oversized data are silently consumed', () => {
	for (const data of [
		'c;?',
		';?',
		'p;YQ==',
		'c;',
		'c;#',
		'c;/w==',
		payload('abc\x00'),
		payload('\u202e'),
		payload('x'.repeat(65537)),
	]) {
		assert.equal(clipboard.offer(data), true);
		assert.equal(clipboard.pending.value, '');
	}
	assert.equal(write.mock.callCount(), 0);
	assert.equal(report.mock.callCount(), 0);
});

test('only explicit confirmation can write, and the reviewed payload stays stable through repeated requests', async () => {
	const text = '第一行\n第二行 🌍';
	clipboard.offer(payload(text));
	assert.equal(clipboard.pending.value, text);
	assert.equal(clipboard.reviewing.value, false);
	await clipboard.confirm();
	assert.equal(write.mock.callCount(), 0);
	clipboard.reviewing.value = true;
	clipboard.offer(payload('replacement'));
	await Promise.all([clipboard.confirm(), clipboard.confirm()]);
	assert.deepEqual(
		write.mock.calls.map((call) => call.arguments),
		[[text]],
	);
	assert.equal(clipboard.pending.value, '');
	assert.equal(clipboard.reviewing.value, false);
});

test('background, snapshot and disconnected sessions cannot retain clipboard requests for later approval', async () => {
	enabled.value = false;
	clipboard.offer(payload('ignored'));
	enabled.value = true;
	assert.equal(clipboard.pending.value, '');
	clipboard.offer(';aGk=');
	assert.equal(clipboard.pending.value, 'hi');
	clipboard.reviewing.value = true;
	enabled.value = false;
	enabled.value = true;
	await clipboard.confirm();
	assert.equal(clipboard.pending.value, '');
	assert.equal(clipboard.reviewing.value, false);
	assert.equal(write.mock.callCount(), 0);
});

test('the browser permission failure stays local, and a late failure after dismissal is discarded', async () => {
	write.mock.mockImplementation(async () => {
		throw new Error('denied');
	});
	clipboard.offer(payload('only once'));
	clipboard.reviewing.value = true;
	await clipboard.confirm();
	assert.deepEqual(report.mock.calls[0].arguments, ['WORKSPACE_CLIPBOARD_WRITE_FAILED']);
	assert.equal(clipboard.pending.value, 'only once');
	const late = clipboard.confirm();
	clipboard.dismiss();
	await late;
	assert.equal(report.mock.callCount(), 1);
	assert.equal(clipboard.pending.value, '');
});

test('xterm consumes OSC 52 across frames without answering a query or replaying the snapshot', async (t) => {
	const terminal = new xterm.Terminal({ allowProposedApi: true });
	t.after(() => terminal.dispose());
	const sent = t.mock.fn();
	terminal.onData(sent);
	terminal.parser.registerOscHandler(52, clipboard.offer);

	const output = (data) => new Promise((resolve) => terminal.write(data, resolve));

	enabled.value = false;
	await output('\x1bc\x1b]52;c;b2xk\x07');
	enabled.value = true;
	await output('\x1b]52;c;?\x1b\\');
	assert.equal(clipboard.pending.value, '');
	await output('\x1b]52;c;bm');
	await output('V3\x07');
	assert.equal(clipboard.pending.value, 'new');
	assert.equal(write.mock.callCount(), 0);
	clipboard.reviewing.value = true;
	await clipboard.confirm();
	assert.deepEqual(
		write.mock.calls.map((call) => call.arguments),
		[['new']],
	);
	assert.equal(sent.mock.callCount(), 0);
});
