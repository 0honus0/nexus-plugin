import { inject, ref, shallowRef, type InjectionKey } from 'vue';
import type { PluginContextApi } from 'nexus-terminal/browser';
import {
	FileFavoritesSchema,
	FilePreferencesSchema,
	type Favorite,
	type FavoriteInput,
} from '../shared/file-preferences-types.js';
import { WorkspaceClient } from './workspace-client.js';

export class FilePreferences {
	readonly confirmDeletion = ref(true);
	readonly favorites = shallowRef<Favorite[]>([]);
	readonly busy = ref(false);
	readonly loaded = ref(false);
	readonly #client: WorkspaceClient;
	#read: Promise<void> | undefined;

	constructor(private readonly context: PluginContextApi) {
		this.#client = new WorkspaceClient(context, context.signal);
	}

	refresh(): Promise<void> {
		return (this.#read ??= this.#refresh());
	}

	async #refresh(): Promise<void> {
		try {
			const [favorites, preferences] = await Promise.all([
				this.#client.request('favorites', 'GET', undefined, FileFavoritesSchema),
				this.#client.request('preferences', 'GET', undefined, FilePreferencesSchema),
			]);
			this.context.signal.throwIfAborted();
			this.confirmDeletion.value = preferences.confirmDeletion;
			this.favorites.value = favorites.items;
			this.loaded.value = true;
		} catch (cause) {
			this.#client.report(cause);
		} finally {
			this.#read = undefined;
		}
	}

	async setConfirmDeletion(confirmDeletion: boolean): Promise<void> {
		try {
			await this.#read;
			const result = await this.#client.request('preferences', 'PUT', { confirmDeletion }, FilePreferencesSchema);
			this.context.signal.throwIfAborted();
			this.confirmDeletion.value = result.confirmDeletion;
		} catch (cause) {
			this.#client.report(cause);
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
			await this.#read;
			const { items } = await this.#client.request(path, method, body, FileFavoritesSchema);
			this.context.signal.throwIfAborted();
			this.favorites.value = items;
			return true;
		} catch (cause) {
			this.#client.report(cause);
			await this.refresh();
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
