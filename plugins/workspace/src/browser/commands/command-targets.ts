import { inject, shallowReactive, type InjectionKey } from 'vue';
import type { TerminalInput } from '../terminal/terminal-input';
interface Target {
	name: string;
	ready(): boolean;
	input: TerminalInput;
}

export class CommandTargets {
	readonly #targets = shallowReactive(new Map<string, Target>());

	list() {
		return [...this.#targets]
			.filter(([, target]) => target.ready())
			.map(([id, target]) => ({ id, name: target.name }));
	}

	register(id: string, target: Target) {
		this.#targets.set(id, target);
		return () => {
			if (this.#targets.get(id) === target) this.#targets.delete(id);
		};
	}

	send(ids: string[], command: string) {
		let count = 0;
		for (const id of ids) {
			const target = this.#targets.get(id);
			if (target?.ready() && target.input.command(command)) count++;
		}
		return count;
	}
}

export const commandTargetsKey: InjectionKey<CommandTargets> = Symbol('workspace-command-targets');

export const useCommandTargets = () => inject(commandTargetsKey)!;
