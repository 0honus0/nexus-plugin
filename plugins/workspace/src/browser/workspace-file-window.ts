import { inject, shallowRef, watch, type InjectionKey, type ShallowRef } from 'vue';
import type { PluginContextApi } from 'nexus-terminal/browser';
import type { FileManagerWindowApi, FileTerminalDirectoryApi } from '@nexus-terminal/file-manager/file-manager-api';
import type { SessionInfo } from '../shared/workspace-types.js';
import { TerminalDirectorySchema } from '../shared/terminal-directory-types.js';

export const workspaceFileWindowKey: InjectionKey<ShallowRef<FileManagerWindowApi | undefined>> =
	Symbol('workspace-file-window');

export function useWorkspaceFileWindow() {
	return inject(workspaceFileWindowKey)!;
}

class TerminalDirectory implements FileTerminalDirectoryApi {
	readonly #route: string;

	constructor(
		private readonly ctx: PluginContextApi,
		id: string,
		binding: string,
		private readonly lifetime: AbortSignal,
	) {
		this.#route = 'sessions/' + id + '/terminal-directory?expectedBinding=' + encodeURIComponent(binding);
	}

	async read(signal: AbortSignal) {
		const active = AbortSignal.any([signal, this.lifetime]);
		active.throwIfAborted();
		const { path } = await this.ctx.app.http.json(this.#route, TerminalDirectorySchema, { signal: active });
		active.throwIfAborted();
		return path;
	}

	async change(path: string, signal: AbortSignal) {
		const active = AbortSignal.any([signal, this.lifetime]);
		active.throwIfAborted();
		await this.ctx.app.http.json(this.#route, TerminalDirectorySchema, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ path }),
			signal: active,
		});
		active.throwIfAborted();
	}
}

export function useWorkspaceFilePane(
	props: { session: SessionInfo; active: boolean; terminalAvailable: boolean; ctx: PluginContextApi },
	files = useWorkspaceFileWindow(),
) {
	const opened = shallowRef<{ owner: FileManagerWindowApi; id: string; binding: string }>();
	const terminalDirectory = shallowRef<FileTerminalDirectoryApi>();
	watch(
		[files, () => props.active, () => props.session.id],
		([owner, active, id]) => {
			if (owner !== opened.value?.owner || id !== opened.value?.id) opened.value = undefined;
			if (!owner || !active || opened.value || props.ctx.signal.aborted) return;
			const { connectionId, endpoint } = props.session;
			// The tab owns the file session across panel remounts. It may still be pinned to an older terminal.
			const binding = owner.openSession(id, { connectionId, endpoint });
			if (binding) opened.value = { owner, id, binding };
		},
		{ immediate: true },
	);
	watch(
		[opened, files, () => props.terminalAvailable, () => props.session.endpoint.binding],
		([entry, owner, connected, binding], _, onCleanup) => {
			terminalDirectory.value = undefined;
			if (!entry || entry.owner !== owner || !connected || entry.binding !== binding) return;
			const operation = new AbortController();
			onCleanup(() => operation.abort());
			terminalDirectory.value = new TerminalDirectory(
				props.ctx,
				entry.id,
				binding,
				AbortSignal.any([props.ctx.signal, operation.signal]),
			);
		},
		{ immediate: true, flush: 'sync' },
	);
	return { opened, terminalDirectory };
}
