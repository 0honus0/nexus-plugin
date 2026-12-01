import { expect, it } from 'vitest';
import { WorkspaceSuspendedOutput } from '../src/node/workspace-suspended-output';

it('pages older output by a stable byte cursor while retaining a separate export', () => {
	const log = new WorkspaceSuspendedOutput();
	const rows = Array.from({ length: 1800 }, (_, index) => `保留输出 ${index} ${'a'.repeat(48)}\r\n`);
	for (const row of rows) log.append(row);

	const latest = log.page();
	expect(latest.before).not.toBeNull();
	expect(latest.data).toContain('保留输出 1799');
	expect(latest.data).not.toContain('保留输出 0 ');
	log.append('\x1b[31m追加\x1b[0m\r\n');
	let older = '';
	let before = latest.before;
	while (before !== null) {
		const page = log.page(before);
		expect(page.before === null || page.before < before).toBe(true);
		older = page.data + older;
		before = page.before;
	}
	expect(older + latest.data).toBe(rows.join('').replaceAll('\r\n', '\n'));
	expect(log.page().data).toContain('追加\n');
	expect(log.export().toString()).toBe(rows.join('') + '\x1b[31m追加\x1b[0m\r\n');
});

it('bounds captured bytes and does not reinterpret expired cursors as latest data', () => {
	const log = new WorkspaceSuspendedOutput();
	log.append('outdated\n'.repeat(5000));
	const retained = log.page();
	expect(retained.before).not.toBeNull();
	for (let index = 0; index < 290; index++) log.append('界'.repeat(6000));
	expect(log.page(retained.before!)).toEqual({ before: null, data: '', truncated: true });
	expect(log.export().byteLength).toBeLessThanOrEqual(4 * 1024 * 1024);
	expect(log.export().toString()).toMatch(/^界+$/u);
	expect(log.page().data).toMatch(/^界+$/u);
});
