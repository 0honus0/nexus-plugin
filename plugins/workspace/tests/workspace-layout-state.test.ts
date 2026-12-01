import { taskOwner } from './fixtures/task-owner';
import { effectScope, onScopeDispose } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkspaceLayoutSchema, type WorkspaceLayout } from '../src/shared/workspace-layout-types';
import { WorkspaceLayoutState } from '../src/browser/presentation/workspace-layout-state';
const { request, report } = vi.hoisted(() => ({ request: vi.fn(), report: vi.fn() }));
vi.mock('../src/browser/workspace-client', () => ({
	WorkspaceClient: class {
		request = request;
		report = report;
	},
}));
afterEach(() => {
	vi.useRealTimers();
	vi.clearAllMocks();
});

const layout = (width: number): WorkspaceLayout =>
	WorkspaceLayoutSchema.parse({
		version: 4,
		locked: true,
		dock: {
			grid: { width, height: 600, orientation: 'HORIZONTAL', root: { type: 'branch', data: [] } },
			panels: {},
		},
	});

function setup() {
	const scope = effectScope();
	const { ctx, controller } = taskOwner();
	const shared = new WorkspaceLayoutState(ctx);
	scope.run(() => onScopeDispose(shared.saveInBackground));
	return { shared, scope, controller };
}

it('shares current edits, coalesces writes and keeps each width profile independent', async () => {
	vi.useFakeTimers();
	request.mockResolvedValue(null);
	const { shared, scope } = setup();
	const a = Symbol('first-session'),
		b = Symbol('second-session');
	shared.update('compact', layout(400), a);
	shared.update('wide', layout(1200), b);
	shared.update('compact', layout(420), b);
	expect(shared.values.get('compact')?.value.dock.grid.width).toBe(420);
	expect(shared.values.get('wide')?.value.dock.grid.width).toBe(1200);
	await shared.flush();
	expect(request.mock.calls.map(([path, method, value]) => [path, method, value.dock.grid.width])).toEqual([
		['layouts/compact', 'PUT', 420],
		['layouts/wide', 'PUT', 1200],
	]);
	scope.stop();
});
it('deduplicates initial reads and does not overwrite a newer edit with an old response', async () => {
	let resolve!: (value: { layout: WorkspaceLayout }) => void;
	request.mockImplementation(
		() =>
			new Promise<{ layout: WorkspaceLayout }>((done) => {
				resolve = done;
			}),
	);
	const { shared, scope } = setup();
	const first = shared.load('compact'),
		second = shared.load('compact');
	expect(request).toHaveBeenCalledTimes(1);
	shared.update('compact', layout(450), Symbol('edit'));
	resolve({ layout: layout(400) });
	await Promise.all([first, second]);
	expect(shared.values.get('compact')?.value.dock.grid.width).toBe(450);
	request.mockResolvedValue(null);
	await shared.flush();
	scope.stop();
});

it('reuses state and serial writes across window disposal and reopening, skipping unchanged captures', async () => {
	vi.useFakeTimers();
	let release!: () => void;
	request.mockImplementation(
		() =>
			new Promise<void>((resolve) => {
				release = resolve;
			}),
	);
	const { shared, scope } = setup();
	const original = layout(400);
	shared.update('wide', original, Symbol('first'));
	const first = shared.flush();
	await Promise.resolve();
	scope.stop();
	const secondScope = effectScope();
	secondScope.run(() => onScopeDispose(shared.saveInBackground));
	shared.update('wide', layout(400), Symbol('same'));
	shared.update('wide', layout(600), Symbol('second'));
	const second = shared.flush();
	expect(request).toHaveBeenCalledTimes(1);
	request.mockResolvedValue(null);
	release();
	await Promise.all([first, second]);
	expect(request.mock.calls.map(([, , value]) => value.dock.grid.width)).toEqual([400, 600]);
	secondScope.stop();
});

it('reads back an ambiguous save without overwriting a later edit queued for the same profile', async () => {
	vi.useFakeTimers();
	let release!: (value: { layout: WorkspaceLayout }) => void;
	request.mockImplementationOnce(async () => {
		throw new Error('response lost');
	});
	request.mockImplementationOnce(
		() =>
			new Promise<{ layout: WorkspaceLayout }>((resolve) => {
				release = resolve;
			}),
	);
	const { shared, scope } = setup();
	shared.update('wide', layout(400), Symbol('first'));
	const first = shared.flush();
	await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
	shared.update('wide', layout(600), Symbol('later'));
	const second = shared.flush();
	request.mockResolvedValue(null);
	release({ layout: layout(400) });
	await Promise.all([first, second]);
	expect(shared.values.get('wide')?.value.dock.grid.width).toBe(600);
	expect(request.mock.calls.map(([, method]) => method)).toEqual(['PUT', undefined, 'PUT']);
	scope.stop();
});

it('evicts an unconfirmed failed layout so reopening can fetch the backend state', async () => {
	vi.useFakeTimers();
	request.mockRejectedValueOnce(new Error('save failed')).mockRejectedValueOnce(new Error('read failed'));
	const { shared, scope } = setup();
	shared.update('wide', layout(400), Symbol('first'));
	await shared.flush();
	expect(shared.values.has('wide')).toBe(false);
	scope.stop();
	request.mockResolvedValue({ layout: layout(700) });
	const reopenedScope = effectScope();
	reopenedScope.run(() => onScopeDispose(shared.saveInBackground));
	await shared.load('wide');
	expect(shared.values.get('wide')?.value.dock.grid.width).toBe(700);
	reopenedScope.stop();
});

it('persists size-only edits for new sessions without bumping shared structure revision', async () => {
	vi.useFakeTimers();
	request.mockResolvedValue(null);
	const { shared, scope } = setup();
	const first = Symbol('session-a'),
		second = Symbol('session-b');

	shared.update('wide', layout(1000), first, true);
	const initialRevision = shared.values.get('wide')?.structureRevision;
	expect(initialRevision).toBeTypeOf('number');

	// Size-only edit updates latest default value & queues save, but does NOT bump structureRevision.
	shared.update('wide', layout(1080), second, false);
	expect(shared.values.get('wide')?.value.dock.grid.width).toBe(1080);
	expect(shared.values.get('wide')?.structureRevision).toBe(initialRevision);

	// Structural shape edit bumps structureRevision so existing sessions sync shape.
	shared.update('wide', layout(1120), second, true);
	expect(shared.values.get('wide')?.structureRevision).toBeGreaterThan(initialRevision!);

	await shared.flush();
	expect(request).toHaveBeenCalledWith('layouts/wide', 'PUT', expect.objectContaining({ version: 4 }));
	scope.stop();
});

it('drops the rest of a captured save batch when the plugin is revoked', async () => {
	const held = Promise.withResolvers<unknown>();
	request.mockReturnValue(held.promise);
	const { shared, scope, controller } = setup();
	const owner = Symbol('owner');
	try {
		shared.update('compact', layout(400), owner);
		shared.update('wide', layout(1000), owner);
		const saving = shared.flush();
		await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
		controller.abort();
		held.resolve(null);
		await saving;
		expect(request).toHaveBeenCalledTimes(1);
	} finally {
		held.resolve(null);
		scope.stop();
	}
});
