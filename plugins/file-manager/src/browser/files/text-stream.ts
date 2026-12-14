import {
	TextFrameSchema,
	type DecodedText,
	type ReadTextOptions,
	type TextMetadata,
} from '../../shared/workspace-text-types.js';

export class TextFileError extends Error {
	constructor(
		readonly code: string,
		readonly hash?: string,
	) {
		super(code);
	}
}

// Each frame covers at most 32 KiB of source data, including JSON escaping.
const maxFrameLength = 1024 * 1024;

export async function readTextStream(
	response: Response,
	options: ReadTextOptions,
	signal: AbortSignal,
): Promise<DecodedText> {
	if (!response.body) throw new Error('WORKSPACE_TRANSFER_SIZE_MISMATCH');
	const reader = response.body.pipeThrough(new TextDecoderStream('utf-8', { fatal: true }), { signal }).getReader();
	const chunks: string[] = [];
	let metadata: TextMetadata | undefined;
	let pending = '';
	let length = 0;
	try {
		for (;;) {
			const { value, done } = await reader.read();
			signal.throwIfAborted();
			if (done) break;
			const lines = (pending + value).split('\n');
			pending = lines.pop()!;
			if (pending.length > maxFrameLength) throw new Error('WORKSPACE_TRANSFER_SIZE_MISMATCH');
			for (const line of lines) {
				if (metadata || line.length > maxFrameLength) throw new Error('WORKSPACE_TRANSFER_SIZE_MISMATCH');
				const frame = TextFrameSchema.parse(JSON.parse(line));
				if ('text' in frame) {
					length += frame.text.length;
					// Count UTF-16 units, never the UTF-8 transport length. Some mappings expand to two units.
					if (length > 2 * options.maxBytes) throw new TextFileError('WORKSPACE_PREVIEW_TOO_LARGE');
					if (frame.text) chunks.push(frame.text);
					continue;
				}
				if (options.expectedHash && frame.hash && frame.hash !== options.expectedHash)
					throw new TextFileError('WORKSPACE_CONFLICT');
				if ('code' in frame) throw new TextFileError(frame.code, frame.hash);
				if (frame.size > options.maxBytes) throw new TextFileError('WORKSPACE_PREVIEW_TOO_LARGE');
				if (options.encoding !== 'auto' && frame.encoding !== options.encoding)
					throw new TextFileError('WORKSPACE_TEXT_INVALID');
				metadata = frame;
			}
		}
		if (!metadata || pending) throw new Error('WORKSPACE_TRANSFER_SIZE_MISMATCH');
		return { ...metadata, text: chunks.join('') };
	} catch (cause) {
		await reader.cancel().catch(() => {});
		signal.throwIfAborted();
		throw cause;
	} finally {
		reader.releaseLock();
	}
}
