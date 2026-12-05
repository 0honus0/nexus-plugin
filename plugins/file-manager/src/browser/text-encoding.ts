export const textEncodings = {
	'utf-8': 'UTF-8',
	'utf-16le': 'UTF-16 LE',
	'utf-16be': 'UTF-16 BE',
	gb18030: 'GB18030',
	gbk: 'GBK',
	big5: 'Big5',
	shift_jis: 'Shift JIS',
	'euc-jp': 'EUC-JP',
	'euc-kr': 'EUC-KR',
	'iso-8859-1': 'ISO-8859-1',
	'iso-8859-15': 'ISO-8859-15',
	'windows-1252': 'Windows-1252',
	'iso-8859-2': 'ISO-8859-2',
	'windows-1250': 'Windows-1250',
	'iso-8859-5': 'ISO-8859-5',
	'windows-1251': 'Windows-1251',
	'koi8-r': 'KOI8-R',
	'koi8-u': 'KOI8-U',
	'iso-8859-7': 'ISO-8859-7',
	'windows-1253': 'Windows-1253',
	'iso-8859-9': 'ISO-8859-9',
	'windows-1254': 'Windows-1254',
	'iso-8859-8': 'ISO-8859-8',
	'windows-1255': 'Windows-1255',
	'iso-8859-6': 'ISO-8859-6',
	'windows-1256': 'Windows-1256',
	'iso-8859-4': 'ISO-8859-4',
	'iso-8859-13': 'ISO-8859-13',
	'windows-1257': 'Windows-1257',
	'windows-1258': 'Windows-1258',
	'tis-620': 'TIS-620',
	'windows-874': 'Windows-874',
} as const;

export type TextEncoding = keyof typeof textEncodings;

export type EncodingChoice = 'auto' | TextEncoding;

export interface DecodedText {
	text: string;
	encoding: TextEncoding;
	bom: boolean;
}

export class UnrepresentableTextError extends Error {}

export class BinaryFileError extends TypeError {}

async function decodeBytes(bytes: Uint8Array<ArrayBuffer>, encoding: TextEncoding, ignoreBOM = false) {
	// The Web Encoding standard aliases these to Windows code pages. Keep the chosen codec exact when saving.
	if (encoding === 'iso-8859-1' || encoding === 'iso-8859-9' || encoding === 'tis-620') {
		const { default: codec } = await import('@vscode/iconv-lite-umd');
		const text = codec.decode(bytes, encoding);
		if (text.includes('\uFFFD')) throw new TypeError('Invalid encoded text');
		return text;
	}
	return new TextDecoder(encoding, { fatal: true, ignoreBOM }).decode(bytes);
}

async function decode(bytes: Uint8Array<ArrayBuffer>, encoding: TextEncoding, bom = false): Promise<DecodedText> {
	const text = await decodeBytes(bytes, encoding);
	if (text.includes('\0')) throw new BinaryFileError('Binary file');
	return { text, encoding, bom };
}

function utf16WithoutSignature(bytes: Uint8Array<ArrayBuffer>): TextEncoding | undefined {
	if (bytes.length < 4 || bytes.length % 2) return;
	const length = Math.min(bytes.length, 1024);
	let evenZeroes = 0;
	let oddZeroes = 0;
	for (let index = 0; index < length; index += 2) {
		if (bytes[index] === 0) evenZeroes++;
		if (bytes[index + 1] === 0) oddZeroes++;
	}
	const minimum = Math.max(2, length / 8);
	if (!evenZeroes && oddZeroes >= minimum) return 'utf-16le';
	if (!oddZeroes && evenZeroes >= minimum) return 'utf-16be';
}

export async function decodeText(buffer: ArrayBuffer, choice: EncodingChoice, fallback: TextEncoding = 'gb18030') {
	const bytes = new Uint8Array(buffer);
	const [a, b, c] = bytes;
	const signature =
		a === 0xff && b === 0xfe
			? 'utf-16le'
			: a === 0xfe && b === 0xff
				? 'utf-16be'
				: a === 0xef && b === 0xbb && c === 0xbf
					? 'utf-8'
					: undefined;
	if (choice !== 'auto') return decode(bytes, choice, signature === choice);
	if (signature) return decode(bytes, signature, true);
	if (bytes.includes(0)) {
		const utf16 = utf16WithoutSignature(bytes);
		if (!utf16) throw new BinaryFileError('Binary file');
		return decode(bytes, utf16);
	}
	try {
		return await decode(bytes, 'utf-8');
	} catch {
		// Only non-Unicode input needs statistical detection.
	}
	let detectedEncoding: TextEncoding | undefined;
	try {
		const { default: detector } = await import('jschardet');
		const { encoding, confidence } = detector.detect(bytes.subarray(0, 256 * 1024), {
			detectEncodings: ['GB18030', 'GB2312', 'GBK', 'Big5', 'SHIFT_JIS', 'EUC-JP', 'EUC-KR', 'windows-1252'],
		});
		const detected = encoding?.toLowerCase();
		const normalized = detected === 'gbk' || detected === 'gb2312' ? 'gb18030' : detected;
		if (normalized && Object.hasOwn(textEncodings, normalized)) {
			if (confidence >= 0.9) return await decode(bytes, normalized as TextEncoding);
			detectedEncoding = normalized as TextEncoding;
		}
	} catch {
		// Statistical detection can pick an encoding that rejects valid GBK bytes.
	}
	try {
		return await decode(bytes, fallback);
	} catch (cause) {
		if (detectedEncoding) return decode(bytes, detectedEncoding);
		throw cause;
	}
}

export async function encodeText(text: string, encoding: TextEncoding, bom: boolean): Promise<Uint8Array<ArrayBuffer>> {
	const source = bom ? '\uFEFF' + text : text;
	if (source.includes('\0')) throw new UnrepresentableTextError();
	const bytes =
		encoding === 'utf-8'
			? new TextEncoder().encode(source)
			: Uint8Array.from((await import('@vscode/iconv-lite-umd')).default.encode(source, encoding));
	// A legacy codec can silently substitute characters that it cannot represent.
	let decoded: string;
	try {
		decoded = await decodeBytes(bytes, encoding, true);
	} catch {
		throw new UnrepresentableTextError();
	}
	if (decoded !== source) throw new UnrepresentableTextError();
	return bytes;
}
