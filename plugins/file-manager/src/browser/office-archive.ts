import { Uint8ArrayReader, ZipReader } from '@zip.js/zip.js';

const MiB = 1024 * 1024;

export async function checkOfficeArchive(bytes: ArrayBuffer, format: 'docx' | 'xlsx', signal?: AbortSignal) {
	const archive = new ZipReader(new Uint8ArrayReader(new Uint8Array(bytes)), { useWebWorkers: false });
	const parts = new Set<string>();
	let total = 0;
	try {
		for await (const entry of archive.getEntriesGenerator()) {
			signal?.throwIfAborted();
			const { filename, uncompressedSize } = entry;
			const limit = format === 'docx' && /\.(?:xml|rels)$/iu.test(filename) ? 8 * MiB : 32 * MiB;
			total += uncompressedSize;
			if (parts.size >= 2048 || total > 96 * MiB || uncompressedSize > limit)
				throw new Error('OFFICE_PREVIEW_TOO_LARGE');
			if (
				entry.encrypted ||
				entry.symlink ||
				parts.has(filename) ||
				/(?:^\/|\\|(?:^|\/)\.\.?($|\/))/u.test(filename)
			)
				throw new Error('Invalid Office archive');
			parts.add(filename);
			if (entry.directory) continue;
			let remaining = uncompressedSize;
			await entry.getData(
				new WritableStream<Uint8Array>({
					write(chunk) {
						remaining -= chunk.byteLength;
						if (remaining < 0) throw new Error('Invalid Office archive entry size');
					},
				}),
				{ signal, checkSignature: true, checkOverlappingEntry: true },
			);
			if (remaining !== 0) throw new Error('Invalid Office archive entry size');
		}
		if (
			!parts.has('[Content_Types].xml') ||
			!parts.has(format === 'docx' ? 'word/document.xml' : 'xl/workbook.xml')
		)
			throw new Error('Invalid Office archive');
	} finally {
		await archive.close();
	}
}
