import type { ClientChannel } from 'ssh2';
import type { WebSocket } from 'ws';

const highWater = 8 * 1024 * 1024;
const lowWater = 1024 * 1024;

/** Bound SSH reads using the WS send buffer, without a browser-consumption ACK.
 * Parser work and network pressure hold separate locks: releasing either cannot resume the other.
 * An unattached/suspended session keeps consuming output into its bounded headless scrollback.
 */
export class TerminalBackpressure {
	#parseLocks = 0;
	#congested = false;
	#paused = false;
	#disposed = false;
	#timer?: ReturnType<typeof setInterval>;

	constructor(
		private readonly channel: ClientChannel,
		private readonly socket: () => WebSocket | undefined,
	) {}

	#apply() {
		if (this.#disposed) return;
		const next = this.#parseLocks > 0 || this.#congested;
		if (this.#paused === next) return;
		this.#paused = next;
		if (next) this.channel.pause();
		else this.channel.resume();
	}

	check() {
		if (this.#disposed) return;
		const current = this.socket();
		const bytes = current?.readyState === 1 ? current.bufferedAmount : 0;
		this.#congested = this.#congested ? bytes > lowWater : bytes >= highWater;
		if (this.#congested && !this.#timer) {
			this.#timer = setInterval(() => this.check(), 50);
			this.#timer.unref();
		} else if (!this.#congested) {
			clearInterval(this.#timer);
			this.#timer = undefined;
		}
		this.#apply();
	}

	parsing(value: boolean) {
		this.#parseLocks = Math.max(0, this.#parseLocks + (value ? 1 : -1));
		this.check();
	}

	dispose() {
		this.#disposed = true;
		clearInterval(this.#timer);
		this.#timer = undefined;
	}
}
