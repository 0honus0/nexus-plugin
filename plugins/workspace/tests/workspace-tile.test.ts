import { expect, it } from 'vitest';
import { ref } from 'vue';
import type { SessionInfo } from '../src/shared/workspace-types';
import { summarizeWorkspaceSessions } from '../src/browser/workspace-tile-state';
import { WorkspaceI18n, workspaceTitle } from '../src/browser/workspace-i18n';

it('summarizes confirmed session states and active transfers without inventing sessions', () => {
	const items = [
		{ state: 'attached', transfers: 2, createdAt: 20, name: 'Workstation' },
		{ state: 'attached', transfers: 0, createdAt: 10, name: 'Database' },
		{ state: 'attached', terminal: 'lost', transfers: 0, createdAt: 30, name: 'Unavailable' },
		{ state: 'suspended', transfers: 0 },
		{ state: 'disconnected', transfers: 0 },
	] as SessionInfo[];
	expect(summarizeWorkspaceSessions(items)).toEqual({
		attached: 2,
		suspended: 1,
		disconnected: 2,
		transfers: 2,
		latestConnectedName: 'Workstation',
	});
	expect(summarizeWorkspaceSessions([])).toEqual({
		attached: 0,
		suspended: 0,
		disconnected: 0,
		transfers: 0,
		latestConnectedName: undefined,
	});
});

it('uses the same localized title for host contributions and live tile text', () => {
	const locale = ref('en');
	const i18n = new WorkspaceI18n(locale);
	try {
		expect(workspaceTitle()).toBe('Workspace');
		expect(i18n.title.value).toBe(workspaceTitle(locale.value));
		expect(i18n.t('tile.attached')).toBe('Connected');
		expect(i18n.t('tile.session', { count: i18n.n(1) })).toBe('1 session');
		expect(i18n.t('tile.sessions', { count: i18n.n(2) })).toBe('2 sessions');
		locale.value = 'zh';
		expect(i18n.title.value).toBe('连接空间');
		expect(workspaceTitle('zh-CN')).toBe(i18n.title.value);
		expect(i18n.t('tile.attached')).toBe('已连接');
		expect(i18n.t('tile.sessions', { count: i18n.n(2) })).toBe('2 个会话');
	} finally {
		i18n.dispose();
	}
});
