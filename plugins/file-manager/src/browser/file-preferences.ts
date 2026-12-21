import { inject, ref, shallowRef, type InjectionKey } from 'vue';
import type { PluginContextApi } from 'nexus-terminal/browser';
import {
	FileFavoritesSchema,
	FilePreferencesSchema,
	ToolbarLayoutSchema,
	type ToolbarLayout,
	type Favorite,
	type FavoriteInput,
} from '../shared/file-preferences-types.js';
import { FileClient } from './file-client.js';

export class FilePreferences {
	readonly toolbar = shallowRef<ToolbarLayout>();
	readonly toolbarBusy = ref(false);
	readonly confirmDeletion = ref(true);
	readonly favorites = shallowRef<Favorite[]>([]);
	readonly busy = ref(false);
	readonly deletionLoaded = ref(false);
	readonly favoritesLoaded = ref(false);
	readonly #client: FileClient;
	#deletionRead?: Promise<void>;
	#deletionWrite?: { value: boolean; done: Promise<void> };
	#favoritesRead?: Promise<void>;

	constructor(private readonly context: PluginContextApi) {
		this.#client = new FileClient(context, context.signal, 15_000);
	}

	async loadToolbar(): Promise<void> {
		if (this.toolbarBusy.value || this.toolbar.value) return;
		this.toolbarBusy.value = true;
		try {
			await this.#readToolbar();
		} finally {
			this.toolbarBusy.value = false;
		}
	}

	async #readToolbar(): Promise<void> {
		try {
			const toolbar = await this.#client.request('preferences/toolbar', 'GET', undefined, ToolbarLayoutSchema);
			this.context.signal.throwIfAborted();
			this.toolbar.value = toolbar;
		} catch (cause) {
			this.#client.report(cause);
		}
	}

	async saveToolbar(toolbar: ToolbarLayout): Promise<boolean> {
		if (this.toolbarBusy.value) return false;
		this.toolbarBusy.value = true;
		try {
			const saved = await this.#client.request('preferences/toolbar', 'PUT', toolbar, ToolbarLayoutSchema);
			this.context.signal.throwIfAborted();
			this.toolbar.value = saved;
			return true;
		} catch (cause) {
			this.#client.report(cause);
			if (!this.context.signal.aborted) await this.#readToolbar();
			return false;
		} finally {
			this.toolbarBusy.value = false;
		}
	}

	refreshDeletion(): Promise<void> {
		return (this.#deletionRead ??= this.#readDeletion());
	}

	async #readDeletion(): Promise<void> {
		try {
			const preferences = await this.#client.request('preferences', 'GET', undefined, FilePreferencesSchema);
			this.context.signal.throwIfAborted();
			this.confirmDeletion.value = preferences.confirmDeletion;
			this.deletionLoaded.value = true;
		} catch (cause) {
			this.#client.report(cause);
		} finally {
			this.#deletionRead = undefined;
		}
	}

	refreshFavorites(): Promise<void> {
		return (this.#favoritesRead ??= this.#readFavorites());
	}

	async #readFavorites(): Promise<void> {
		try {
			const favorites = await this.#client.request('favorites', 'GET', undefined, FileFavoritesSchema);
			this.context.signal.throwIfAborted();
			this.favorites.value = favorites.items;
			this.favoritesLoaded.value = true;
		} catch (cause) {
			this.#client.report(cause);
		} finally {
			this.#favoritesRead = undefined;
		}
	}

	setConfirmDeletion(confirmDeletion: boolean): Promise<void> {
		// 多个窗口共享删除策略，按提交顺序落盘并合并连续的相同选择。
		const previous = this.#deletionWrite;
		if (previous?.value === confirmDeletion) return previous.done;
		const done = this.#writeDeletion(confirmDeletion, previous?.done).finally(() => {
			if (this.#deletionWrite?.done === done) this.#deletionWrite = undefined;
		});
		this.#deletionWrite = { value: confirmDeletion, done };
		return done;
	}

	async #writeDeletion(confirmDeletion: boolean, previous?: Promise<void>): Promise<void> {
		try {
			await previous;
			await this.#deletionRead;
			if (this.context.signal.aborted) return;
			const result = await this.#client.request('preferences', 'PUT', { confirmDeletion }, FilePreferencesSchema);
			this.context.signal.throwIfAborted();
			this.confirmDeletion.value = result.confirmDeletion;
		} catch (cause) {
			if (this.context.signal.aborted) return;
			this.#client.report(cause);
			// 写入结果不确定时先恢复确认，随后只读取服务端的实际配置。
			this.confirmDeletion.value = true;
			await this.refreshDeletion();
		}
	}

	save(value: FavoriteInput, item?: Favorite): Promise<boolean> {
		return item
			? this.#write('favorites/' + item.id, 'PUT', { ...value, version: item.version })
			: this.#write('favorites', 'POST', value);
	}

	remove(item: Favorite): Promise<boolean> {
		return this.#write(
			'favorites/' + item.id + '?' + new URLSearchParams({ version: String(item.version) }),
			'DELETE',
		);
	}

	useFavorite(id: string): Promise<boolean> {
		return this.#write('favorites/' + id + '/use', 'POST');
	}

	async #write(path: string, method: string, body?: unknown): Promise<boolean> {
		if (this.busy.value) return false;
		this.busy.value = true;
		try {
			await this.#favoritesRead;
			const { items } = await this.#client.request(path, method, body, FileFavoritesSchema);
			this.context.signal.throwIfAborted();
			this.favorites.value = items;
			return true;
		} catch (cause) {
			this.#client.report(cause);
			await this.refreshFavorites();
			return false;
		} finally {
			this.busy.value = false;
		}
	}
}

export const filePreferencesKey: InjectionKey<FilePreferences> = Symbol('file-preferences');

export function useFilePreferences(): FilePreferences {
	return inject(filePreferencesKey)!;
}
