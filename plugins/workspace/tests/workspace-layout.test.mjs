import assert from 'node:assert/strict';
import test from 'node:test';
import { createRenderer } from 'vue';
import { useWorkspaceLayout } from '../src/browser/presentation/use-workspace-layout.ts';
import { workspaceLayoutStateKey } from '../src/browser/presentation/workspace-layout-state.ts';
import { WorkspaceLayoutSchema } from '../src/shared/workspace-layout-types.ts';

test('restoring a layout without the primary pane registers each fallback panel once and cleans up on exit', async () => {
	const saved = WorkspaceLayoutSchema.parse({
		version: 4,
		locked: true,
		dock: {
			grid: { root: { type: 'branch', data: [] }, width: 480, height: 600, orientation: 'HORIZONTAL' },
			panels: {},
		},
	});
	let subscriptions = 0;

	const subscribe = () => ({ dispose() {} });

	const api = {
		panels: [],
		groups: [],
		onDidAddGroup: subscribe,
		onWillShowOverlay: subscribe,
		onWillDrop: subscribe,
		onDidLayoutChange: subscribe,
		minimumWidth: 0,
		minimumHeight: 0,

		layout(width, height) {
			Object.assign(this, { width, height });
		},

		fromJSON() {},

		toJSON: () => saved.dock,

		clear() {
			this.panels.length = 0;
		},

		updateOptions() {},

		getPanel(id) {
			return this.panels.find((panel) => panel.id === id);
		},

		addPanel({ id }) {
			const panel = {
				id,
				group: { header: {} },
				api: {
					setActive() {},

					setTitle() {},

					onDidVisibilityChange() {
						subscriptions++;
						return {
							dispose() {
								subscriptions--;
							},
						};
					},
				},
			};
			this.panels.push(panel);
			return panel;
		},
	};
	let layout;
	const renderer = createRenderer({
		createComment: () => ({}),

		insert() {},

		remove() {},
	});
	const app = renderer.createApp({
		setup() {
			layout = useWorkspaceLayout({
				ctx: { signal: new AbortController().signal, app: { log: { report: assert.fail } } },
				view: { onBeforeClose: () => () => {} },
				active: true,
				session: { id: 'session' },
				i18n: { t: (key) => key },
			});
			return () => null;
		},
	});
	app.provide(workspaceLayoutStateKey, {
		values: new Map([['compact', { value: saved, structureRevision: 1 }]]),

		registerSession: () => () => {},

		load() {},

		saveInBackground() {},
	});
	app.mount({});
	try {
		layout.resizeViewport(480, 600);
		layout.ready({ api });
		await Promise.resolve();
		assert.equal(layout.loaded.value, true);
		assert.equal(api.panels.length, 1);
		assert.equal(subscriptions, 1);
	} finally {
		app.unmount();
	}
	assert.equal(subscriptions, 0);
});
