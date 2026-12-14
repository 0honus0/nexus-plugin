import assert from 'node:assert/strict';
import test from 'node:test';
import { WorkspacePreviewFile } from '../src/browser/files/workspace-preview-file.ts';
import { applyLineEndings, openText, PreviewSession } from '../src/browser/preview-document.ts';
import { previewFormat } from '../src/browser/preview-formats.ts';
import { textEncodings } from '../src/shared/workspace-text-types.ts';

const signal = new AbortController().signal;
const maxBytes = previewFormat('note.gbk').maxBytes;
const hash = 'a'.repeat(64);
const metadata = { hash, size: 8, encoding: 'gbk', bom: false };
const automatic = { encoding: 'auto', maxBytes };
const options = { encoding: 'gbk', bom: false, expectedHash: hash, maxBytes };
const encoder = new TextEncoder();

function frame(value) {
	return JSON.stringify(value) + '\n';
}

class Preview {
	source = new AbortController();
	requests = [];
	response;
	file = new WorkspacePreviewFile(
		{
			binary: async (path, init) => {
				this.requests.push({ url: new URL(path, 'https://fixture/'), init });
				return this.response;
			},
		},
		new PreviewSession(this.source.signal),
		{},
		'session',
		'server',
		{ path: '/文 档+#.gbk', name: '文 档+#.gbk', size: 8 },
		'reuse',
	);
}

test('manual reopen passes all 32 encoding names unchanged, the original byte hash and the GBK hint', async () => {
	const preview = new Preview();
	assert.equal(Object.keys(textEncodings).length, 32);
	for (const encoding of Object.keys(textEncodings)) {
		const original = { ...metadata, encoding, size: 1 };
		preview.response = new Response(frame({ text: 'X' }) + frame(original));
		const text = await preview.file.readText(
			{
				encoding,
				fallback: previewFormat('note.gbk').encodingHint,
				maxBytes,
				expectedHash: hash,
			},
			signal,
		);
		assert.deepEqual(text, { ...original, text: 'X' });
		const { url } = preview.requests.at(-1);
		assert.equal(url.pathname, '/sessions/session/text');
		assert.deepEqual(Object.fromEntries(url.searchParams), {
			path: preview.file.path,
			encoding,
			fallback: 'gbk',
			maxBytes: String(maxBytes),
			expectedHash: hash,
		});
	}
});

test('NDJSON boundaries may split UTF-8 and line endings, including a literal leading U+FEFF', async () => {
	const text = '\ufeff文😀\r\nB\rC\n';
	const original = { ...metadata, size: 22, encoding: 'utf-16be', bom: true };
	const preview = new Preview();
	const bytes = encoder.encode(frame({ text: text.slice(0, 5) }) + frame({ text: text.slice(5) }) + frame(original));
	let index = 0;
	preview.response = new Response(
		new ReadableStream({
			pull(controller) {
				if (index === bytes.length) controller.close();
				else controller.enqueue(bytes.subarray(index, ++index));
			},
		}),
	);
	const decoded = await preview.file.readText(automatic, signal);
	assert.deepEqual(decoded, { ...original, text });
	const { url } = preview.requests[0];
	assert.equal(url.searchParams.has('expectedHash'), false);
	assert.equal(url.searchParams.get('fallback'), 'gb18030');
	const document = openText(decoded);
	assert.equal(document.draft, '\ufeff文😀\nB\nC\n');
	assert.equal(document.originalLineEnding, 'mixed');
	assert.equal(applyLineEndings(document.draft, document.lineEnding, document.mixedLineEndings), text);
});

test('a missing, malformed or duplicate final frame never commits a partial document', async () => {
	const preview = new Preview();
	const data = frame({ text: '中文测试' });
	for (const tail of [
		'',
		'{"hash":',
		frame(metadata).trim(),
		frame(metadata) + frame(metadata),
		frame(metadata) + data,
		frame({ ...metadata, hash: 'x' }),
		frame({ ...metadata, encoding: 'unknown' }),
		frame({ ...metadata, bom: true }),
		frame({ ...metadata, size: maxBytes + 1 }),
		frame({ ...metadata, encoding: 'utf-8' }),
		frame({ code: 'WORKSPACE_OPERATION_FAILED' }),
	]) {
		preview.response = new Response(data + tail);
		await assert.rejects(preview.file.readText(options, signal));
	}
	preview.response = new Response(new Blob([data, '{"text":"', Uint8Array.of(255), '"}\n', frame(metadata)]));
	await assert.rejects(preview.file.readText(options, signal));
	preview.response = new Response(data + frame({ ...metadata, hash: 'b'.repeat(64) }));
	await assert.rejects(preview.file.readText(options, signal), { code: 'WORKSPACE_CONFLICT' });
	for (const code of ['WORKSPACE_TEXT_INVALID', 'WORKSPACE_TEXT_BINARY']) {
		preview.response = new Response(data + frame({ code, hash, size: 8 }));
		await assert.rejects(preview.file.readText(automatic, signal), { code, hash });
	}
});

test('canceling either the source or the view cancels a blocked text stream', { timeout: 3000 }, async () => {
	for (const owner of ['source', 'view']) {
		const preview = new Preview();
		const view = new AbortController();
		const started = Promise.withResolvers();
		const canceled = Promise.withResolvers();
		preview.response = new Response(
			new ReadableStream({
				start(controller) {
					controller.enqueue(encoder.encode(frame({ text: 'prefix' })));
				},

				pull() {
					started.resolve();
				},

				cancel() {
					canceled.resolve();
				},
			}),
		);
		const result = preview.file.readText(automatic, view.signal);
		await started.promise;
		(owner === 'view' ? view : preview.source).abort();
		await assert.rejects(result, { name: 'AbortError' });
		await canceled.promise;
	}
});

test('a 16 MiB source remains editable when the UTF-8 transport needs 24 MiB', async () => {
	const preview = new Preview();
	const content = '中文测试'.repeat(4096);
	const block = encoder.encode(frame({ text: content }));
	const original = { ...metadata, size: maxBytes, encoding: 'gb18030' };
	let count = 512;
	preview.response = new Response(
		new ReadableStream({
			pull(controller) {
				if (count-- > 0) controller.enqueue(block);
				else {
					controller.enqueue(encoder.encode(frame(original)));
					controller.close();
				}
			},
		}),
	);
	const document = openText(await preview.file.readText(automatic, signal));
	assert.equal(document.draft.length, maxBytes / 2);
	assert.equal(document.draft.slice(-4), '中文测试');
	assert.equal(document.size, maxBytes);
	const saved = { ...original, hash: 'b'.repeat(64) };
	preview.response = Response.json(saved);
	assert.deepEqual(
		await preview.file.saveText(new Blob([document.draft]), { ...options, encoding: document.encoding }, signal),
		saved,
	);
	const { url, init } = preview.requests.at(-1);
	assert.equal(init.method, 'PUT');
	assert.equal(init.headers['content-type'], 'application/octet-stream');
	assert.equal(init.body.size, 24 * 1024 * 1024);
	assert.deepEqual(Object.fromEntries(url.searchParams), {
		path: preview.file.path,
		size: String(init.body.size),
		encoding: 'gb18030',
		bom: 'false',
		maxBytes: String(maxBytes),
		expectedHash: hash,
	});
});

test('a missing or mismatched save receipt cannot replace the editor snapshot', async () => {
	const preview = new Preview();
	for (const response of [
		new Response(null, { status: 204 }),
		Response.json({ ...metadata, encoding: 'utf-8' }),
		Response.json({ ...metadata, size: maxBytes + 1 }),
	]) {
		preview.response = response;
		await assert.rejects(preview.file.saveText(new Blob(['文']), options, signal), {
			code: 'WORKSPACE_TRANSFER_UNKNOWN',
		});
	}
});
