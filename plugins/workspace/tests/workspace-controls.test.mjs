import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { expandCommand } from '../src/browser/commands/command-expansion.ts';
import { createRenderer, h, ref, shallowRef, ssrContextKey } from 'vue';

test('workspace controls handle delayed command and editor receipts', async (t) => {
	// Load real SFC setup functions and their injection keys in the same Vue module graph.
	const server = await createServer({
		root: resolve(import.meta.dirname, '..'),
		configFile: false,
		plugins: [vue()],
		server: { middlewareMode: true, watch: null, hmr: false, ws: false },
		optimizeDeps: { noDiscovery: true },
	});
	t.after(() => server.close());

	const load = (file) => server.ssrLoadModule('/src/browser/' + file);

	const { default: QuickCommands } = await load('commands/QuickCommands.vue');
	const { default: TerminalThemes } = await load('appearance/TerminalThemes.vue');
	const { default: TerminalBackgrounds } = await load('appearance/TerminalBackgrounds.vue');
	const { workspaceServicesKey } = await load('workspace-services.ts');
	const { workspaceCatalogKey } = await load('catalog/workspace-catalog.ts');
	const { workspaceBackgroundKey, provideBackgroundView } = await load('appearance/workspace-background.ts');
	const { commandTargetsKey } = await load('commands/command-targets.ts');
	globalThis.window = new EventTarget();
	t.after(() => {
		delete globalThis.window;
	});
	const renderer = createRenderer({
		createComment: () => ({}),

		insert() {},

		remove() {},
	});
	const saved = Promise.withResolvers();
	const longCommand = '界'.repeat(32000);
	const sent = [];
	const busy = ref(false);
	const catalog = {
		state: ref({ commands: [{ id: '1', name: 'test', tags: [], command: longCommand }] }),
		busy,
		report: t.mock.fn(),

		used() {
			busy.value = true;
			return saved.promise.finally(() => {
				busy.value = false;
			});
		},

		save: t.mock.fn(() => saved.promise),
	};
	const background = {
		savePreset: t.mock.fn(() => saved.promise),

		refresh() {},
	};
	const targets = {
		list: () => [{ id: '1', name: 'local' }],

		send(_ids, text) {
			sent.push(text);
			return 1;
		},
	};
	const props = {
		sessionId: '1',
		i18n: {
			t: (key) => key,

			n: String,
		},
		ctx: { app: { log: { report() {} } } },
	};
	let quick, theme, bg;
	const app = renderer.createApp({
		setup() {
			provideBackgroundView({ state: ref({}) }, background);
			return () =>
				h({
					setup() {
						quick = QuickCommands.setup(props, { expose() {} });
						theme = TerminalThemes.setup(props, { expose() {} });
						bg = TerminalBackgrounds.setup(props, { expose() {} });
						return () => null;
					},
				});
		},
	});
	const getUiTabs = t.mock.fn(() => ({ name: 'UiTabs' }));
	app.provide(ssrContextKey, {});
	app.provide(workspaceServicesKey, shallowRef({ ui: { getUiTabs } }));
	app.provide(workspaceCatalogKey, catalog);
	app.provide(workspaceBackgroundKey, background);
	app.provide(commandTargetsKey, targets);
	app.mount({});
	let mounted = true;
	t.after(() => {
		if (mounted) app.unmount();
	});

	assert.equal(getUiTabs.mock.callCount(), 1);

	const enter = (extra = {}) =>
		quick.keydown({
			key: 'Enter',

			preventDefault() {},

			...extra,
		});

	enter({ repeat: true });
	enter({ isComposing: true });
	assert.equal(sent.length, 0);
	enter();
	enter();
	assert.deepEqual(sent, [longCommand]);
	const saves = [];
	for (const editor of [theme, bg]) {
		editor.edit();
		editor.name.value = 'old';
		if (editor === bg) editor.content.value = '<p>old</p>';
		saves.push(editor.save());
		editor.editing.value = false;
		editor.edit();
		editor.name.value = 'new';
	}
	assert.equal(catalog.save.mock.callCount(), 1);
	assert.equal(background.savePreset.mock.callCount(), 1);
	saved.resolve(true);
	await Promise.all(saves);
	for (const editor of [theme, bg]) {
		assert.equal(editor.editing.value, true);
		assert.equal(editor.name.value, 'new');
		await editor.save();
		assert.equal(editor.editing.value, false);
	}
	assert.equal(busy.value, false);
	enter({ repeat: true });
	assert.equal(sent.length, 1);
	enter();
	assert.equal(sent.length, 2);
	await quick.send({ id: '1' }, longCommand + 'x', ['1']);
	await quick.send({ id: '1' }, 'a\0b', ['1']);
	assert.deepEqual(
		catalog.report.mock.calls.map((call) => call.arguments[0].code),
		['WORKSPACE_COMMAND_INVALID', 'WORKSPACE_COMMAND_INVALID'],
	);
	assert.equal(sent.length, 2);

	const themeText = Promise.withResolvers();
	const htmlText = Promise.withResolvers();
	const savesBefore = catalog.save.mock.callCount();

	const fileEvent = (name, content) => ({
		target: {
			files: [
				{
					name,
					size: 80,

					text: () => content.promise,
				},
			],
		},
	});

	const readingTheme = theme.importTheme(fileEvent('new.json', themeText));
	const readingHtml = bg.importHtml(fileEvent('new.html', htmlText));
	mounted = false;
	app.unmount();
	themeText.resolve(JSON.stringify({ name: 'new', colors: { background: '#333333', foreground: '#ffffff' } }));
	htmlText.resolve('<p>new</p>');
	await Promise.all([readingTheme, readingHtml]);
	assert.equal(bg.editing.value, false);
	assert.equal(catalog.save.mock.callCount(), savesBefore);
});

test('command expansion stays within the catalog limit and never evaluates replacement text', () => {
	const variable = '${x}';
	assert.equal(expandCommand(variable.repeat(8000), { x: 'abcd' }), 'abcd'.repeat(8000));
	assert.equal(expandCommand(variable.repeat(8000), { x: 'abcde' }), undefined);
	assert.equal(expandCommand(variable + 'a', { x: 'z'.repeat(32000) }), undefined);
	assert.equal(expandCommand(variable, { x: '${other}', other: 'second' }), '${other}');
	assert.equal(expandCommand(variable, {}), variable);
});
