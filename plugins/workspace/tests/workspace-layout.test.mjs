import assert from 'node:assert/strict';
import test from 'node:test';
import { createRenderer, nextTick, ref, shallowReactive, shallowRef } from 'vue';
import manifest from '../package.json' with { type: 'json' };
import { workspaceCatalogKey } from '../src/browser/catalog/workspace-catalog.ts';
import { resolveLayoutProfile } from '../src/browser/layout-profile.ts';
import { keyboardOpenKey } from '../src/browser/presentation/presentation-types.ts';
import { usePresentation } from '../src/browser/presentation/use-presentation.ts';
import { workspaceLayoutStateKey } from '../src/browser/presentation/workspace-layout-state.ts';
import { WorkspaceLayoutSchema } from '../src/shared/workspace-layout-types.ts';
import { workspaceFileWindowKey } from '../src/browser/workspace-file-window.ts';

test('terminal installation only requests file management as an optional service', () => {
	const id = '@nexus-terminal/file-manager';
	assert.equal(Object.hasOwn(manifest.nexus.dependsOn, id), false);
	assert.equal(manifest.nexus.optionalServices[id], '~0.0.1');
});

function serialize(ids) {
	return {
		grid: {
			width: 960,
			height: 600,
			orientation: 'HORIZONTAL',
			root: {
				type: 'branch',
				data: ids.map((id) => ({ type: 'leaf', data: { id, views: [id] }, size: 320 })),
			},
		},
		panels: Object.fromEntries(ids.map((id) => [id, { id, contentComponent: id }])),
	};
}

function subscribe() {
	return { dispose() {} };
}

class Dock {
	panels = [];
	groups = [];
	subscriptions = 0;
	minimumWidth = 0;
	minimumHeight = 0;
	onDidAddGroup = subscribe;
	onWillShowOverlay = subscribe;
	onWillDrop = subscribe;
	onDidLayoutChange = subscribe;

	layout(width, height) {
		Object.assign(this, { width, height });
	}

	updateOptions() {}

	clear() {
		this.panels = [];
	}

	fromJSON({ panels }) {
		this.clear();
		for (const panel of Object.values(panels)) this.addPanel(panel);
	}

	toJSON() {
		return serialize(this.panels.map(({ id }) => id));
	}

	getPanel(id) {
		return this.panels.find((panel) => panel.id === id);
	}

	addPanel({ id }) {
		const panel = {
			id,
			group: { header: {} },
			api: {
				isVisible: true,

				onDidVisibilityChange: () => {
					this.subscriptions++;
					return {
						dispose: () => this.subscriptions--,
					};
				},

				close: () => this.panels.splice(this.panels.indexOf(panel), 1),

				setActive() {},

				setTitle() {},
			},
		};
		this.panels.push(panel);
		return panel;
	}
}

async function mount(t, width, saved) {
	const files = shallowRef();
	const active = ref(true);
	const api = new Dock();
	let presentation, actions, snapshot;
	const context = {
		ctx: { app: { log: { report: assert.fail } }, signal: new AbortController().signal },
		view: {
			state: ref({ mode: 'normal' }),

			onBeforeClose: () => () => {},

			registerActions(value) {
				actions = value;
				return () => {};
			},
		},

		get active() {
			return active.value;
		},

		session: { id: 'session' },
		input: { modifiers: new Set() },
		transport: {
			canInput: ref(true),
			attached: ref(true),
			generation: ref(1),
			latency: ref(),
			terminalClosed: ref(false),
		},
		i18n: { t: (key) => key },
	};
	const app = createRenderer({
		createComment: () => ({}),

		insert() {},

		remove() {},
	}).createApp({
		setup() {
			presentation = usePresentation(
				() => context,
				() => false,
			);
			return () => null;
		},
	});
	app.provide(workspaceFileWindowKey, files);
	app.provide(workspaceCatalogKey, { state: ref({ preferences: { localEcho: 'auto' } }) });
	app.provide(keyboardOpenKey, ref(false));
	const values = shallowReactive(new Map());
	if (saved) {
		values.set(resolveLayoutProfile(width, 600), {
			value: WorkspaceLayoutSchema.parse({ version: 4, locked: true, dock: saved }),
			structureRevision: 1,
		});
	}
	app.provide(workspaceLayoutStateKey, {
		values,

		update(profile, value, owner, changed) {
			const revision = values.get(profile)?.structureRevision ?? 0;
			values.set(profile, { value, owner, structureRevision: changed ? revision + 1 : revision || 1 });
		},

		registerSession(_id, read) {
			snapshot = read;
			return () => {};
		},

		load() {},

		saveInBackground() {},
	});
	app.mount({});
	t.after(() => {
		app.unmount();
		assert.equal(api.subscriptions, 0);
	});
	presentation.resize(width, 600);
	presentation.resizeViewport(width, 600);
	presentation.ready({ api });
	await nextTick();
	await nextTick();

	function checkEntries(available) {
		const windowItems = actions.items();
		const buttons = [...windowItems, ...presentation.navigation.value];
		assert.equal(
			buttons.some(({ id }) => id === 'files'),
			available && presentation.profile.value === 'compact' && !presentation.panelVisibility.files,
		);
		assert.equal(presentation.config.value.regions.includes('files'), available);
		assert.equal(
			presentation.availablePanes.value.some(({ id }) => id === 'files'),
			available && !presentation.panelVisibility.files,
		);
		assert.ok(windowItems.some(({ id }) => id === 'themes'));
		assert.equal(
			windowItems.find(({ id }) => id === 'edit-layout')?.label,
			presentation.locked.value ? 'editLayout' : 'cancelLayout',
		);
		assert.equal(presentation.visible('terminal'), true);
		assert.equal(presentation.loaded.value, true);
		assert.equal(api.subscriptions, api.panels.length);
	}

	async function enable(enabled) {
		files.value = enabled
			? {
					transfersOpen: ref(false),

					hideTransfers() {},
				}
			: undefined;
		await nextTick();
		await nextTick();
		checkEntries(enabled);
	}

	checkEntries(false);
	return { presentation, api, actions, enable, active, files, checkEntries, values, snapshot };
}

test('restoring a layout without the primary pane registers each fallback panel once and cleans up on exit', async (t) => {
	const { api } = await mount(t, 480, serialize([]));
	assert.equal(api.panels.length, 1);
	assert.equal(api.subscriptions, 1);
});

test('a background session applies service loss before returning to its saved dock', async (t) => {
	const { api, enable, active, files, checkEntries } = await mount(t, 960, serialize(['terminal', 'files']));
	await enable(true);
	active.value = false;
	await nextTick();
	files.value = undefined;
	await nextTick();
	active.value = true;
	await nextTick();
	await nextTick();
	checkEntries(false);
	assert.equal(api.getPanel('files'), undefined);
});

for (const saved of [undefined, serialize(['terminal', 'files', 'commands'])]) {
	test(
		'wide file service can attach, detach and return with ' + (saved ? 'saved' : 'default') + ' panes',
		async (t) => {
			const { api, actions, enable, presentation } = await mount(t, 960, saved);
			assert.equal(api.getPanel('files'), undefined);
			assert.ok(api.getPanel('commands'));
			await enable(true);
			assert.ok(api.getPanel('files'));
			await enable(false);
			assert.equal(api.getPanel('files'), undefined);
			actions.onSelect('edit-layout');
			presentation.setPane('files', true);
			assert.equal(api.getPanel('files'), undefined);
			await enable(true);
			assert.ok(api.getPanel('files'));
		},
	);
}

test('optional file availability preserves a deliberately closed wide pane', async (t) => {
	const { api, enable } = await mount(t, 960, serialize(['terminal', 'status']));
	const terminal = api.getPanel('terminal');
	await enable(true);
	assert.equal(api.getPanel('files'), undefined);
	assert.equal(api.getPanel('terminal'), terminal);
});

test('a compact file sheet is dismissed on withdrawal without rebuilding the terminal', async (t) => {
	const { api, presentation, enable } = await mount(t, 480);
	const terminal = api.getPanel('terminal');
	await enable(true);
	const action = presentation.navigation.value.find(({ id }) => id === 'files');
	action.run();
	assert.equal(presentation.visible('files'), true);
	await enable(false);
	action.run();
	assert.equal(presentation.visible('files'), false);
	await enable(true);
	assert.equal(presentation.visible('files'), false);
	assert.equal(api.getPanel('terminal'), terminal);
});

test('only editing can change modules, and pinned panes replace compact shortcuts', async (t) => {
	const { presentation, actions, api, enable, checkEntries } = await mount(t, 480);
	await enable(true);
	presentation.setPane('files', true);
	assert.equal(api.getPanel('files'), undefined);
	actions.onSelect('themes');
	assert.equal(presentation.visible('themes'), true);
	actions.onSelect('edit-layout');
	assert.equal(presentation.visible('themes'), false);
	assert.equal(presentation.locked.value, false);
	presentation.setPane('terminal', false);
	assert.ok(api.getPanel('terminal'));
	presentation.setPane('files', true);
	presentation.setPane('files', true);
	assert.ok(api.getPanel('files'));
	checkEntries(true);
	presentation.setPane('files', false);
	checkEntries(true);
	assert.equal(presentation.visible('files'), false);
});

test('toolbar order and visibility stay local until Save and survives file pane removal and reattachment', async (t) => {
	const { presentation, actions, enable, values } = await mount(t, 960);
	await enable(true);
	actions.onSelect('edit-layout');
	const draft = { order: ['second', 'first'], hidden: ['first'] };
	presentation.fileToolbar.value = draft;
	presentation.setPane('files', false);
	assert.equal(values.has('wide'), false);
	presentation.setPane('files', true);
	presentation.saveLayout();
	assert.equal(presentation.locked.value, true);
	assert.deepEqual(values.get('wide').value.fileToolbar, draft);
	assert.equal(values.has('compact'), false);
	await enable(false);
	await enable(true);
	assert.deepEqual(presentation.fileToolbar.value, draft);
	actions.onSelect('edit-layout');
	presentation.reset();
	assert.deepEqual(presentation.fileToolbar.value, { order: [], hidden: [] });
	actions.onSelect('edit-layout');
	assert.deepEqual(presentation.fileToolbar.value, draft);
	actions.onSelect('edit-layout');
	presentation.reset();
	presentation.saveLayout();
	assert.equal(values.get('wide').value.fileToolbar, undefined);
});

test('cancel restores the original dock and never publishes the draft, even through suspension or tab switches', async (t) => {
	const { presentation, actions, api, values, snapshot, active } = await mount(
		t,
		960,
		serialize(['terminal', 'commands']),
	);
	const original = values.get('wide');
	const previous = snapshot();
	actions.onSelect('edit-layout');
	presentation.reset();
	assert.ok(api.getPanel('status'));
	presentation.setPane('commands', false);
	active.value = false;
	await nextTick();
	active.value = true;
	await nextTick();
	assert.equal(presentation.locked.value, false);
	assert.deepEqual(snapshot(), previous);
	assert.equal(values.get('wide'), original);
	actions.onSelect('edit-layout');
	await nextTick();
	assert.ok(api.getPanel('commands'));
	assert.equal(api.getPanel('status'), undefined);
	assert.equal(values.get('wide'), original);
	assert.equal(api.panels.length, api.subscriptions);
});

test('only Save publishes a compact module and remembered keyboard changes', async (t) => {
	const { presentation, actions, values, api } = await mount(t, 480);
	actions.onSelect('edit-layout');
	presentation.toolOpen.keyboard = true;
	presentation.setPane('commands', true);
	await nextTick();
	assert.equal(values.size, 0);
	actions.onSelect('edit-layout');
	await nextTick();
	assert.equal(presentation.toolOpen.keyboard, false);
	assert.equal(api.getPanel('commands'), undefined);
	assert.equal(values.size, 0);
	actions.onSelect('edit-layout');
	presentation.toolOpen.keyboard = true;
	presentation.setPane('commands', true);
	presentation.saveLayout();
	assert.ok(values.get('compact').value.dock.panels.commands);
	assert.equal(values.get('compact').value.tools.keyboard, true);
	actions.onSelect('edit-layout');
	presentation.setPane('commands', false);
	presentation.resize(960, 600);
	await nextTick();
	await nextTick();
	assert.equal(presentation.locked.value, true);
	assert.ok(values.get('compact').value.dock.panels.commands);
	assert.equal(values.has('wide'), false);
});
