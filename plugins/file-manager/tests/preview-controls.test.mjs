import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import vue from '@vitejs/plugin-vue';
import { createServer } from 'vite';
import { createRenderer, nextTick, reactive, shallowRef, ssrContextKey } from 'vue';
import { createI18n } from 'vue-i18n';
import { inputScaleService } from '../../ui/tests/input-scale-service.mjs';
import { isDirty, openText, PreviewDocument } from '../src/browser/preview-document.ts';
import { previewFormat } from '../src/browser/preview-formats.ts';

test('preview toolbar keeps the editor and protects drafts during mode changes, reopen and save', async (t) => {
	const server = await createServer({
		root: resolve(import.meta.dirname, '..'),
		configFile: false,
		plugins: [vue()],
		server: { middlewareMode: true, watch: null, hmr: false },
		optimizeDeps: { noDiscovery: true },
	});
	t.after(() => server.close());
	const { default: FilePreview } = await server.ssrLoadModule('/src/browser/FilePreview.vue');
	const { fileManagerServicesKey } = await server.ssrLoadModule('/src/browser/file-manager-services.ts');
	const saveStarted = Promise.withResolvers();
	const receipt = Promise.withResolvers();
	const save = t.mock.fn((body, { expectedHash: hash }) => {
		saveStarted.resolve({ body, hash });
		return receipt.promise;
	});
	const readText = t.mock.fn(async () => {
		throw Object.assign(new Error(), { code: 'WORKSPACE_TEXT_INVALID' });
	});
	const source = new AbortController();
	const tab = reactive(
		new PreviewDocument(
			{
				name: 'draft.md',
				path: '/draft.md',
				source: { readOnly: false, signal: source.signal },
				saveText: save,
				readText,
			},
			previewFormat('draft.md'),
		),
	);
	const original = 'Old\r\n';
	tab.text = openText({ text: original, encoding: 'utf-8', bom: false, size: 5, hash: 'a'.repeat(64) });
	const notices = [];
	const props = reactive({
		tab,
		visible: true,
		focused: true,
		signal: new AbortController().signal,
		log: { report: ({ code }) => notices.push(code) },
	});
	const renderer = createRenderer({
		createComment: () => ({}),

		insert() {},

		remove() {},
	});
	let preview;
	const app = renderer.createApp({
		setup() {
			preview = FilePreview.setup(props, {
				expose() {},

				emit() {},
			});
			return () => null;
		},
	});
	app.use(createI18n({ legacy: false, locale: 'en' }));
	app.provide(ssrContextKey, {});
	app.provide(fileManagerServicesKey, shallowRef({ ui: inputScaleService }));
	app.mount({});
	t.after(() => app.unmount());
	assert.equal(preview.state.value, 'ready');
	assert.deepEqual(
		preview.modeOptions.value.map(({ mode }) => mode),
		['preview', 'split', 'edit'],
	);
	assert.equal(preview.encodingOptions.value.length, 33);
	preview.runFileAction('mode:edit');
	assert.equal(tab.mode, 'edit');
	await nextTick();
	assert.equal(preview.editorOpened.value, true);
	tab.text.draft = 'New\n';
	preview.runFileAction('mode:preview');
	assert.equal(tab.mode, 'preview');
	await nextTick();
	assert.equal(preview.editorOpened.value, true);
	assert.equal(preview.editorVisible.value, false);
	preview.runFileAction('mode:split');
	assert.equal(tab.mode, 'split');
	preview.chooseEncoding('gbk');
	assert.equal(preview.reloadPrompt.value, true);
	preview.reloadPrompt.value = false;
	assert.equal(tab.text.draft, 'New\n');
	assert.equal(tab.encodingChoice, 'auto');
	const saving = preview.save();
	await preview.save();
	const { body, hash } = await saveStarted.promise;
	assert.equal(save.mock.callCount(), 1);
	assert.equal(hash, tab.text.hash);
	assert.equal(await body.text(), 'New\r\n');
	preview.chooseEncoding('gbk');
	assert.equal(preview.reloadPrompt.value, false);
	tab.text.draft = 'Later\n';
	receipt.resolve({ hash: 'b'.repeat(64), size: 5, encoding: 'utf-8', bom: false });
	await saving;
	assert.equal(tab.text.original, 'New\n');
	assert.equal(tab.text.draft, 'Later\n');
	assert.equal(isDirty(tab), true);
	assert.deepEqual(notices, ['FILE_PREVIEW_SAVED']);

	// The saved five bytes cannot be reopened as UTF-16. Keep the editable draft on failure.
	const current = tab.text;
	await preview.load('utf-16le', true);
	assert.equal(preview.state.value, 'ready');
	assert.equal(tab.text, current);
	assert.equal(tab.text.draft, 'Later\n');
	assert.equal(tab.encodingChoice, 'auto');
	assert.equal(notices.at(-1), 'FILE_PREVIEW_DECODE_FAILED');

	assert.equal(readText.mock.calls[0].arguments[0].expectedHash, 'b'.repeat(64));
	readText.mock.mockImplementation(async () => {
		throw Object.assign(new Error(), { code: 'WORKSPACE_CONFLICT' });
	});
	await preview.load('gbk', true);
	assert.equal(notices.at(-1), 'FILE_PREVIEW_CONFLICT');
	assert.equal(tab.text, current);
	tab.text.encoding = 'gbk';
	tab.text.draft = 'Later😀\n';
	save.mock.mockImplementation(async () => {
		throw Object.assign(new Error(), { code: 'WORKSPACE_TEXT_UNREPRESENTABLE' });
	});
	await preview.save();
	assert.equal(notices.at(-1), 'FILE_PREVIEW_UNREPRESENTABLE');
	assert.equal(tab.text.draft, 'Later😀\n');
	assert.equal(tab.text.encoding, 'gbk');
	assert.equal(tab.text.hash, 'b'.repeat(64));
	preview.runFileAction('saveEncoding');
	assert.equal(preview.saveEncodingOpen.value, true);
	assert.equal(preview.saveEncoding.value, 'utf-8');
	const saved = { encoding: 'utf-8', hash: 'c'.repeat(64), size: 11, bom: false };
	save.mock.mockImplementation(async () => saved);
	await preview.save(preview.saveEncoding.value);
	assert.equal(save.mock.calls.at(-1).arguments[1].encoding, 'utf-8');
	assert.equal(tab.text.encoding, 'utf-8');
	assert.equal(tab.text.hash, saved.hash);
	assert.equal(tab.encodingChoice, 'utf-8');
	assert.equal(isDirty(tab), false);
	await preview.save();
	await preview.save('gbk');
	assert.equal(save.mock.callCount(), 3);
	tab.text.bom = true;
	tab.text.draft += '1';
	save.mock.mockImplementation(async (_, { encoding, bom }) => ({ ...saved, encoding, bom }));
	await preview.save('utf-16be');
	assert.equal(tab.text.bom, true);
	assert.equal(tab.text.encoding, 'utf-16be');
	tab.text.draft += '2';
	await preview.save('gb18030');
	assert.equal(tab.text.bom, false);
	assert.equal(tab.text.encoding, 'gb18030');
	tab.text.draft += '\ud800';
	await preview.save();
	assert.equal(save.mock.callCount(), 5);
	assert.equal(notices.at(-1), 'FILE_PREVIEW_INVALID_CHARACTERS');
	tab.text.draft = 'ok';
	for (const [code, notice] of [
		['WORKSPACE_CONFLICT', 'FILE_PREVIEW_CONFLICT'],
		['WORKSPACE_PREVIEW_TOO_LARGE', 'FILE_PREVIEW_TOO_LARGE'],
		['WORKSPACE_ATOMIC_SAVE_UNAVAILABLE', 'FILE_PREVIEW_ATOMIC_SAVE_UNAVAILABLE'],
		['WORKSPACE_TRANSFER_SIZE_MISMATCH', 'FILE_PREVIEW_SAVE_FAILED'],
		['WORKSPACE_TRANSFER_UNKNOWN', 'FILE_PREVIEW_SAVE_UNKNOWN'],
		['WORKSPACE_OPERATION_FAILED', 'FILE_PREVIEW_SAVE_FAILED'],
	]) {
		save.mock.mockImplementation(async () => {
			throw Object.assign(new Error(), { code });
		});
		await preview.save('utf-8');
		assert.equal(notices.at(-1), notice);
		assert.equal(tab.text.encoding, 'gb18030');
		assert.equal(tab.text.draft, 'ok');
		assert.equal(isDirty(tab), true);
		assert.equal(tab.saving, false);
	}

	const { TextFileError } = await server.ssrLoadModule('/src/browser/files/text-stream.ts');
	tab.text = undefined;
	for (const [code, state] of [
		['WORKSPACE_TEXT_BINARY', 'binary'],
		['WORKSPACE_TEXT_INVALID', 'invalidText'],
	]) {
		readText.mock.mockImplementation(async () => {
			throw new TextFileError(code, saved.hash);
		});
		await preview.load('auto');
		assert.equal(preview.state.value, state);
		assert.equal(tab.undecodedHash, saved.hash);
	}
	tab.format = previewFormat('draft.gbk');
	readText.mock.mockImplementation(async () => ({ ...saved, encoding: 'gbk', text: '中文' }));
	await preview.load('gbk', true);
	assert.equal(readText.mock.calls.at(-1).arguments[0].expectedHash, saved.hash);
	assert.equal(readText.mock.calls.at(-1).arguments[0].fallback, 'gbk');
	assert.equal(tab.text.draft, '中文');
	assert.equal(tab.undecodedHash, undefined);

	const delayed = Promise.withResolvers();
	readText.mock.mockImplementation(async () => delayed.promise);
	const pending = preview.load('utf-8', true);
	source.abort();
	delayed.resolve({ ...saved, text: 'stale' });
	await pending;
	assert.equal(tab.text.draft, '中文');
	assert.equal(preview.state.value, 'ready');
});
