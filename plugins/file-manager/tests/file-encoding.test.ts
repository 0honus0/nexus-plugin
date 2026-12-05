import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeText, encodeText, UnrepresentableTextError } from '../src/browser/text-encoding.js';
import { applyLineEndings, isDirty, openText } from '../src/browser/preview-document.js';
import { previewFormat } from '../src/browser/preview-formats.js';

test('encoded text preserves Unicode signatures and automatically opens legacy text', async () => {
	const text = '路径：文件 ✨\r\nsecond line';
	for (const encoding of ['utf-8', 'utf-16le', 'utf-16be'] as const) {
		const bytes = await encodeText(text, encoding, true);
		assert.deepEqual(await decodeText(bytes.buffer, 'auto'), { text, encoding, bom: true });
	}
	const gbk = Uint8Array.of(0xd6, 0xd0, 0xce, 0xc4).buffer;
	assert.deepEqual(await decodeText(gbk, 'auto'), { text: '中文', encoding: 'gb18030', bom: false });
	assert.equal((await decodeText(gbk, 'gb18030')).text, '中文');
	await assert.rejects(decodeText(gbk, 'utf-8'));
	const misdetectedGbk = Uint8Array.of(0x93, 0xed, 0xd9, 0xf1, 0x8f, 0xf0).buffer;
	await assert.rejects(decodeText(misdetectedGbk, 'shift_jis'));
	assert.deepEqual(await decodeText(misdetectedGbk, 'auto'), { text: '擁亳忦', encoding: 'gb18030', bom: false });
	assert.deepEqual(await decodeText(misdetectedGbk, 'auto', 'gbk'), { text: '擁亳忦', encoding: 'gbk', bom: false });
	const utf8 = new TextEncoder().encode('中文').buffer;
	assert.deepEqual(await decodeText(utf8, 'auto', 'gbk'), { text: '中文', encoding: 'utf-8', bom: false });
	for (const encoding of ['utf-16le', 'utf-16be'] as const) {
		const text = 'hello 日本語\r\nend';
		const bytes = await encodeText(text, encoding, false);
		assert.deepEqual(await decodeText(bytes.buffer, 'auto'), { text, encoding, bom: false });
	}
	await assert.rejects(decodeText(Uint8Array.of(0, 1, 2).buffer, 'auto'), /Binary file/);
});

test('write back uses the selected codec and rejects lossy substitutions', async () => {
	for (const [encoding, text, hex] of [
		['gbk', '中文', 'd6d0cec4'],
		['gb18030', '中文', 'd6d0cec4'],
		['big5', '中文', 'a4a4a4e5'],
		['shift_jis', '日本', '93fa967b'],
		['euc-jp', '日本', 'c6fccbdc'],
		['euc-kr', '한국', 'c7d1b1b9'],
		['iso-8859-1', '\u0080é', '80e9'],
		['iso-8859-15', '€', 'a4'],
		['windows-1252', 'café €', '636166e92080'],
		['windows-1251', 'Привет', 'cff0e8e2e5f2'],
		['tis-620', 'ไทย', 'e4b7c2'],
	] as const) {
		const bytes = await encodeText(text, encoding, false);
		assert.equal(Buffer.from(bytes).toString('hex'), hex);
		assert.equal((await decodeText(bytes.buffer, encoding)).text, text);
	}
	const supplementary = await encodeText('中文😀', 'gb18030', false);
	assert.equal((await decodeText(supplementary.buffer, 'gb18030')).text, '中文😀');
	await assert.rejects(encodeText('中文😀', 'gbk', false), UnrepresentableTextError);
	await assert.rejects(encodeText('中文', 'windows-1252', false), UnrepresentableTextError);
});

test('detects editor syntax and tracks explicit line conversions without changing the original bytes', async () => {
	const source = 'one\r\ntwo\nthree\r';
	const bytes = new TextEncoder().encode(source);
	const text = openText(await decodeText(bytes.buffer, 'auto'), bytes.buffer);
	assert.equal(text.lineEnding, 'mixed');
	assert.equal(text.draft, 'one\ntwo\nthree\n');
	assert.equal(isDirty({ text }), false);
	assert.equal(applyLineEndings(text.draft, text.lineEnding, text.mixedLineEndings), source);
	text.lineEnding = '\r';
	assert.equal(isDirty({ text }), true);
	assert.equal(applyLineEndings(text.draft, text.lineEnding, text.mixedLineEndings), 'one\rtwo\rthree\r');
	text.lineEnding = 'mixed';
	assert.equal(isDirty({ text }), false);
	for (const [name, language] of [
		['Dockerfile', 'dockerfile'],
		['main.c', 'cpp'],
		['data.sql', 'sql'],
		['startup.sh', 'shell'],
		['style.scss', 'scss'],
		['module.tsx', 'typescript'],
		['unknown.extension', 'text'],
	]) {
		assert.equal(previewFormat(name).kind, 'text');
		assert.equal((previewFormat(name) as { language?: string }).language, language);
	}
});
