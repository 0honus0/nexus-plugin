import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import vue from '@vitejs/plugin-vue';
import { createServer } from 'vite';
import { createRenderer, nextTick, reactive, ssrContextKey } from 'vue';
import { createI18n } from 'vue-i18n';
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
	const saveStarted = Promise.withResolvers();
	const receipt = Promise.withResolvers();
	const save = t.mock.fn((body, hash) => {
		saveStarted.resolve({ body, hash });
		return receipt.promise;
	});
	const tab = reactive(
		new PreviewDocument(
			{ name: 'draft.md', path: '/draft.md', source: { readOnly: false }, save },
			previewFormat('draft.md'),
		),
	);
	const original = 'Old\r\n';
	tab.bytes = new TextEncoder().encode(original).buffer;
	tab.text = openText({ text: original, encoding: 'utf-8', bom: false }, tab.bytes);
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
	receipt.resolve();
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
});
