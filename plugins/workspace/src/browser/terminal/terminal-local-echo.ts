import { eastAsianWidth } from 'get-east-asian-width';
import type { LocalEchoMode } from '../../shared/workspace-catalog-types';

// Predict common printable text only. Combining marks, emoji, controls and line wrapping
// fall back to xterm/remote echo; no private xterm Unicode API or cursor rollback is needed.
const printable =
	/^[\x20-\x7e\u3000\u3001-\u303f\u3041-\u3096\u30a0-\u30fa\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7a3\uff01-\uff60]+$/u;
const secretPrompt =
	/(?:password|passphrase|verification\s*code|one[- ]time|otp|token|密码|口令|验证码)[^\r\n]{0,120}[:：]\s*$/iu;
const requiredSlowEchoes = 2;

export function terminalTextWidth(text: string) {
	return [...text].reduce(
		(width, char) => width + eastAsianWidth(char.codePointAt(0)!, { ambiguousAsWide: false }),
		0,
	);
}

/** Tracks likely echoes without changing terminal output or storing input outside the session.
 * Even `on` first observes a real echo after Enter/control input. Password prompt detection is
 * a conservative heuristic, not knowledge of the remote PTY's ECHO flag.
 */
export class TerminalLocalEcho {
	#pending: { text: string; sentAt: number; predicted: boolean }[] = [];
	#submitted = false;
	#observed = false;
	#slowSamples = 0;
	#secret = false;
	#tail = '';

	constructor(
		private readonly mode: () => LocalEchoMode,
		private readonly now = () => performance.now(),
	) {}

	get automaticEnabled() {
		return this.#slowSamples >= requiredSlowEchoes && !this.#secret && this.mode() === 'auto';
	}

	get predictionEnabled() {
		return !this.#secret && (this.mode() === 'on' || this.automaticEnabled);
	}

	get awaitingEcho() {
		return this.#pending.length > 0;
	}

	#clear() {
		this.#pending = [];
		this.#submitted = false;
		this.#observed = false;
	}

	input(text: string, eligible = true) {
		if (!eligible || this.mode() === 'off' || this.#secret) {
			this.#clear();
			return;
		}
		if (text === '\r') {
			// The submitted line can still confirm latency. The next prompt needs its own echo.
			this.#submitted = this.awaitingEcho;
			this.#observed = false;
			return;
		}
		if (
			!printable.test(text) ||
			/[\p{M}\p{Cf}]/u.test(text) ||
			text.length > 256 ||
			this.#pending.reduce((size, item) => size + item.text.length, 0) + text.length > 256
		) {
			this.#clear();
			return;
		}
		if (this.#submitted) return;
		const predicted = this.#observed && this.predictionEnabled && this.#pending.every((item) => item.predicted);
		this.#pending.push({ text, sentAt: this.now(), predicted });
	}

	output(text: string, appended?: string) {
		// Keep enough context for prompts split across WS frames.
		this.#tail = (this.#tail + text)
			.split(/[\r\n]/)
			.at(-1)!
			.slice(-256);
		this.#secret = secretPrompt.test(this.#tail);
		if (
			this.#secret ||
			(appended !== undefined &&
				!this.#pending
					.map((item) => item.text)
					.join('')
					.startsWith(appended))
		) {
			this.#clear();
			return;
		}
		for (const char of appended ?? text) {
			const first = this.#pending[0];
			if (!first || !first.text.startsWith(char)) {
				this.#clear();
				return;
			}
			first.text = first.text.slice(char.length);
			if (!first.text) {
				this.#pending.shift();
				this.#observed = !this.#submitted;
				this.#slowSamples =
					this.now() - first.sentAt >= 120 ? Math.min(requiredSlowEchoes, this.#slowSamples + 1) : 0;
			}
		}
		if (!this.awaitingEcho) this.#submitted = false;
	}

	text() {
		if (this.#pending.some((item) => this.now() - item.sentAt > 2000)) this.expire();
		return !this.#submitted && this.#pending.every((item) => item.predicted)
			? this.#pending.map((item) => item.text).join('')
			: '';
	}

	expire() {
		// An idle prompt keeps its measured latency. The next keystroke still needs a confirmed echo.
		if (this.#pending.length) this.#slowSamples = 0;
		this.#clear();
	}

	reset() {
		this.#clear();
		this.#slowSamples = 0;
		this.#secret = false;
		this.#tail = '';
	}
}
