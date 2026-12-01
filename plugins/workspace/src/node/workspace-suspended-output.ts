import { randomUUID } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';

const blockSize = 16 * 1024;
const retainedBlocks = 256;
const pageBytes = 32 * 1024;

/** Append-only PTY bytes with stable absolute cursors and a bounded retained tail. */
export class WorkspaceSuspendedOutput {
	readonly id = randomUUID();
	readonly #blocks: Buffer[] = [];
	#start = 0;
	#end = 0;

	append(text: string) {
		const bytes = Buffer.from(text);
		for (let offset = 0; offset < bytes.length;) {
			const position = this.#end % blockSize;
			if (position === 0) {
				this.#blocks.push(Buffer.allocUnsafe(blockSize));
				if (this.#blocks.length > retainedBlocks) {
					this.#blocks.shift();
					this.#start += blockSize;
				}
			}
			const size = Math.min(blockSize - position, bytes.length - offset);
			bytes.copy(this.#blocks.at(-1)!, position, offset, offset + size);
			offset += size;
			this.#end += size;
		}
	}

	page(before = this.#end) {
		const first = this.#firstCharacter();
		let end = Math.min(this.#end, Math.max(first, before));
		while (end > first && end < this.#end && this.#isContinuation(end)) end--;
		let start = Math.max(first, end - pageBytes);
		if (start > first) {
			while (start < end && this.#isContinuation(start)) start++;
			const probe = this.#read(start, Math.min(end, start + 2048));
			const newline = probe.indexOf(0x0a);
			if (newline >= 0 && start + newline + 1 < end) start += newline + 1;
		}
		const data = stripVTControlCharacters(this.#read(start, end).toString('utf8'))
			.replaceAll('\r\n', '\n')
			.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu, '');
		return { data, before: start > first ? start : null, truncated: first > 0 };
	}

	export(): Buffer {
		return this.#read(this.#firstCharacter(), this.#end);
	}

	#firstCharacter(): number {
		let start = this.#start;
		while (start < this.#end && this.#isContinuation(start)) start++;
		return start;
	}

	#isContinuation(offset: number): boolean {
		const relative = offset - this.#start;
		return (this.#blocks[Math.floor(relative / blockSize)][relative % blockSize] & 0xc0) === 0x80;
	}

	#read(start: number, end: number): Buffer {
		const data = Buffer.allocUnsafe(end - start);
		for (let cursor = start; cursor < end;) {
			const relative = cursor - this.#start;
			const position = relative % blockSize;
			const size = Math.min(blockSize - position, end - cursor);
			this.#blocks[Math.floor(relative / blockSize)].copy(data, cursor - start, position, position + size);
			cursor += size;
		}
		return data;
	}
}
