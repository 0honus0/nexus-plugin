import { z } from 'zod';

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

export function isTextEncoding(value: unknown): value is TextEncoding {
	return typeof value === 'string' && Object.hasOwn(textEncodings, value);
}

export function supportsBom(encoding: TextEncoding): boolean {
	return encoding === 'utf-8' || encoding === 'utf-16le' || encoding === 'utf-16be';
}

const hash = z.string().regex(/^[a-f0-9]{64}$/u);

const size = z.int().nonnegative();

/** Both the digest and the byte count refer to the remote file, including any BOM. */
export const TextMetadataSchema = z
	.strictObject({
		hash,
		size,
		encoding: z.custom<TextEncoding>(isTextEncoding),
		bom: z.boolean(),
	})
	.refine(({ encoding, bom }) => !bom || supportsBom(encoding));

export const TextFrameSchema = z.union([
	z.strictObject({ text: z.string() }),
	TextMetadataSchema,
	z.strictObject({ code: z.string().min(1), hash: hash.optional(), size: size.optional() }),
]);

export type TextMetadata = z.infer<typeof TextMetadataSchema>;

export interface DecodedText extends TextMetadata {
	text: string;
}

export interface ReadTextOptions {
	maxBytes: number;
	encoding: EncodingChoice;
	fallback?: 'gb18030' | 'gbk';
	expectedHash?: string;
}

export interface SaveTextOptions {
	maxBytes: number;
	encoding: TextEncoding;
	bom: boolean;
	expectedHash: string;
}
