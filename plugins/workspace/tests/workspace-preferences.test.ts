import { taskOwner } from './fixtures/task-owner';
import { effectScope } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkspaceCatalogSchema, createDefaultWorkspacePreferences } from '../src/shared/workspace-catalog-types';
import { WorkspaceCatalog } from '../src/browser/catalog/workspace-catalog';
import { WorkspaceBackground } from '../src/browser/appearance/workspace-background';
import { BackgroundSnapshotSchema, defaultBackgroundSettings } from '../src/shared/workspace-background-types';

const { request, report, binary } = vi.hoisted(() => ({ request: vi.fn(), report: vi.fn(), binary: vi.fn() }));
vi.mock('../src/browser/workspace-client', () => ({
	WorkspaceClient: class {
		request = request;
		report = report;
		binary = binary;
	},
}));

afterEach(() => {
	vi.clearAllMocks();
});

it('saves coalesced field changes after the submitting window is disposed', async () => {
	const saved = WorkspaceCatalogSchema.parse({
		favorites: [],
		commands: [],
		themes: [],
		preferences: { ...createDefaultWorkspacePreferences(), version: 2 },
	});
	request.mockImplementation(async (_path, method, data) =>
		method === 'PUT' ? { ...saved, preferences: { ...data, version: data.version + 1 } } : saved,
	);
	const { ctx } = taskOwner();
	const scope = effectScope();
	const catalog = new WorkspaceCatalog(ctx);
	void catalog.refresh();
	try {
		await vi.waitFor(() => expect(catalog.loaded.value).toBe(true));
		const [font, stroke] = scope.run(() => [
			catalog.preferences({ display: { fontFamily: 'Settings Mono' } }),
			catalog.preferences({ display: { stroke: { enabled: true } } }),
		])!;
		expect(catalog.state.value.preferences.display).toMatchObject({
			fontFamily: 'Settings Mono',
			stroke: { enabled: true },
		});
		scope.stop();
		await expect(Promise.all([font, stroke])).resolves.toEqual([true, true]);
		expect(request).toHaveBeenLastCalledWith(
			'catalog/preferences',
			'PUT',
			expect.objectContaining({
				version: 2,
				display: expect.objectContaining({
					fontFamily: 'Settings Mono',
					stroke: expect.objectContaining({ enabled: true }),
				}),
			}),
			WorkspaceCatalogSchema,
		);
		expect(catalog.state.value.preferences.version).toBe(3);
		expect(report).not.toHaveBeenCalled();
	} finally {
		scope.stop();
	}
});

it('writes image mutations against the confirmed version after a pending settings update', async () => {
	const saved = BackgroundSnapshotSchema.parse({
		settings: defaultBackgroundSettings,
		version: 3,
		image: null,
		presets: [],
	});
	const changed = { ...saved, version: 4, settings: { ...saved.settings, enabled: true } };
	const write = Promise.withResolvers<typeof saved>();
	const { ctx } = taskOwner();
	request.mockImplementation((_path, method) => (method === 'PATCH' ? write.promise : Promise.resolve(saved)));
	binary.mockResolvedValue(Response.json({ ...changed, version: 5 }));
	const background = new WorkspaceBackground(ctx);
	await expect(background.refresh()).resolves.toBe(true);
	const editing = background.patch({ enabled: true });
	const uploading = background.upload(new File(['background'], 'image.png'));
	await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
	expect(binary).not.toHaveBeenCalled();
	write.resolve(changed);
	await expect(Promise.all([editing, uploading])).resolves.toEqual([true, true]);
	expect(binary).toHaveBeenCalledWith(
		'appearance/image',
		expect.objectContaining({ headers: { 'Content-Type': 'application/octet-stream', 'If-Match': '4' } }),
	);
	expect(background.state.value.version).toBe(5);
});

it('skips duplicate preference writes once confirmed and retains a repeated intent after failure', async () => {
	const saved = WorkspaceCatalogSchema.parse({
		favorites: [],
		commands: [],
		themes: [],
		preferences: { ...createDefaultWorkspacePreferences(), version: 2 },
	});
	const firstWrite = Promise.withResolvers<never>();
	let writes = 0;
	request.mockImplementation(async (_path, method, data) => {
		if (method !== 'PUT') return saved;
		if (++writes === 1) return firstWrite.promise;
		return { ...saved, preferences: { ...data, version: data.version + 1 } };
	});
	const { ctx } = taskOwner();
	const scope = effectScope();
	const catalog = new WorkspaceCatalog(ctx);
	void catalog.refresh();
	try {
		await vi.waitFor(() => expect(catalog.loaded.value).toBe(true));
		const initial = catalog.theme('dracula');
		await vi.waitFor(() => expect(writes).toBe(1));
		const repeated = catalog.theme('dracula');
		firstWrite.reject({ code: 'ERR_NETWORK' });
		await expect(Promise.all([initial, repeated])).resolves.toEqual([false, true]);
		await expect(catalog.theme('dracula')).resolves.toBe(true);
		expect(writes).toBe(2);
		expect(catalog.state.value.preferences).toMatchObject({ version: 3, theme: 'dracula' });
	} finally {
		scope.stop();
	}
});
