import { read, set_cptable, utils, type CellObject, type WorkBook, type WorkSheet } from 'xlsx';
import * as codepages from 'xlsx/dist/cpexcel.full.mjs';
import Papa from 'papaparse';
import { checkOfficeArchive } from './office-archive.js';
import {
	spreadsheetColumns,
	spreadsheetMaximumColumns,
	type SpreadsheetLimits,
	type SpreadsheetMatch,
	type SpreadsheetPage,
	type SpreadsheetRequest,
	type SpreadsheetResponse,
	type SpreadsheetSource,
} from './spreadsheet-preview.js';

const emptyCell = { text: '', numeric: false };
const maximumMatches = 10_000;
let workbook: WorkBook | undefined;
let csvColumns: number | undefined;
let searchGeneration = 0;

function sheetRange(sheet: WorkSheet) {
	const range = sheet['!ref'] && utils.decode_range(sheet['!ref']);
	if (!range) return undefined;
	const { s, e } = range;
	if (
		![s.r, s.c, e.r, e.c].every(Number.isSafeInteger) ||
		e.r < s.r ||
		e.c < s.c ||
		s.r < 0 ||
		s.c < 0 ||
		e.r >= 1048576 ||
		e.c >= 16384
	)
		throw new Error('Invalid worksheet range');
	return range;
}

function displayText(cell: CellObject) {
	return cell.w ?? String(cell.v ?? '');
}

function pageFor(
	sheet: WorkSheet,
	rowOffset: number,
	columnOffset: number,
	limits: SpreadsheetLimits,
): SpreadsheetPage {
	const range = sheetRange(sheet);
	if (!range) return { rows: [], columns: [], rowOffset: 0, columnOffset: 0, totalRows: 0, totalColumns: 0 };
	const totalRows = range.e.r - range.s.r + 1;
	const totalColumns = csvColumns ?? range.e.c - range.s.c + 1;
	const shownColumns = Math.min(totalColumns, limits.maxColumns);
	rowOffset = Math.floor(Math.min(rowOffset, totalRows - 1) / limits.rows) * limits.rows;
	columnOffset = Math.floor(Math.min(columnOffset, shownColumns - 1) / spreadsheetColumns) * spreadsheetColumns;

	const columns = Array.from({ length: Math.min(spreadsheetColumns, shownColumns - columnOffset) }, (_, index) => {
		const column = range.s.c + columnOffset + index;
		const width = sheet['!cols']?.[column];
		const pixels = width?.wpx ?? (width?.wch ? width.wch * 7 + 12 : undefined) ?? 132;
		return {
			label: utils.encode_col(column),
			width: Number.isFinite(pixels) ? Math.min(320, Math.max(72, pixels)) : 132,
		};
	});
	const dense = sheet['!data'] as (CellObject | undefined)[][] | undefined;
	const rows = Array.from({ length: Math.min(limits.rows, totalRows - rowOffset) }, (_, index) => {
		const row = range.s.r + rowOffset + index;
		const cells = columns.map((_, position) => {
			const column = range.s.c + columnOffset + position;
			const cell = dense
				? dense[row]?.[column]
				: (sheet[utils.encode_cell({ r: row, c: column })] as CellObject | undefined);
			return cell ? { text: displayText(cell), numeric: cell.t === 'n' } : emptyCell;
		});
		return { number: row + 1, cells };
	});
	return { rows, columns, rowOffset, columnOffset, totalRows, totalColumns };
}

async function open(source: SpreadsheetSource) {
	csvColumns = undefined;
	if ('text' in source) {
		const result = utils.book_new();
		const { data } = Papa.parse<string[]>(source.text, { skipEmptyLines: 'greedy' });
		csvColumns = 0;
		for (const row of data) {
			csvColumns = Math.max(csvColumns, row.length);
			row.length = Math.min(row.length, spreadsheetMaximumColumns);
		}
		utils.book_append_sheet(result, utils.aoa_to_sheet(data, { dense: true }), 'CSV');
		return result;
	}
	const { bytes, extension } = source;
	if (extension === 'xlsx') await checkOfficeArchive(bytes, 'xlsx');
	else {
		const header = new DataView(bytes);
		const compound = header.byteLength >= 8 && header.getBigUint64(0) === 0xd0cf11e0a1b11ae1n;
		const biff = header.byteLength >= 4 && header.getUint8(0) === 9 && [0, 2, 4, 8].includes(header.getUint8(1));
		if (!compound && !biff) throw new Error('Invalid XLS workbook');
		set_cptable(codepages);
	}
	return read(bytes, {
		type: 'array',
		dense: true,
		cellStyles: true,
		cellHTML: false,
		cellFormula: false,
		cellText: true,
	});
}

function* searchableCells(sheet: WorkSheet, maxColumns: number) {
	const range = sheetRange(sheet);
	if (!range) return;
	const { s, e } = range;
	const lastColumn = Math.min(e.c, s.c + maxColumns - 1);
	const dense = sheet['!data'] as (CellObject | undefined)[][] | undefined;
	if (dense) {
		// Enumerate materialized rows rather than traversing a potentially enormous sparse range.
		for (const key of Object.keys(dense)) {
			const r = Number(key);
			if (r < s.r || r > e.r) continue;
			const row = dense[r];
			for (let c = s.c; c <= Math.min(lastColumn, row.length - 1); c++) {
				const cell = row[c];
				if (cell) yield { row: r - s.r, column: c - s.c, cell };
			}
		}
		return;
	}
	const cells = [];
	for (const key of Object.keys(sheet)) {
		if (key.startsWith('!')) continue;
		const { r, c } = utils.decode_cell(key);
		if (r >= s.r && r <= e.r && c >= s.c && c <= lastColumn)
			cells.push({ row: r - s.r, column: c - s.c, cell: sheet[key] as CellObject });
	}
	yield* cells.sort((a, b) => a.row - b.row || a.column - b.column);
}

async function search(book: WorkBook, request: Extract<SpreadsheetRequest, { kind: 'search' }>, generation: number) {
	const query = request.query.toLowerCase();
	const matches: SpreadsheetMatch[] = [];
	let scanned = 0;
	for (const sheet of book.SheetNames) {
		for (const { row, column, cell } of searchableCells(book.Sheets[sheet], request.maxColumns)) {
			if (++scanned % 2000 === 0) {
				await new Promise<void>((resolve) => setTimeout(resolve, 0));
				if (generation !== searchGeneration) return;
			}
			if (!displayText(cell).toLowerCase().includes(query)) continue;
			if (matches.length === maximumMatches) return { matches, truncated: true };
			matches.push({ sheet, row, column });
		}
	}
	return { matches, truncated: false };
}

self.addEventListener('message', async ({ data }: MessageEvent<SpreadsheetRequest>) => {
	if (data.kind === 'cancelSearch') {
		searchGeneration++;
		return;
	}
	let result: SpreadsheetResponse;
	try {
		if (data.kind === 'open') {
			searchGeneration++;
			workbook = await open(data.source);
			const sheets = workbook.SheetNames;
			const { location, limits } = data;
			const available = sheets.includes(location.sheet);
			const sheet = available ? location.sheet : sheets[0];
			if (!sheet) throw new Error('Workbook has no worksheets');
			result = {
				kind: 'opened',
				id: data.id,
				sheets,
				sheet,
				page: pageFor(
					workbook.Sheets[sheet],
					available ? location.rowOffset : 0,
					available ? location.columnOffset : 0,
					limits,
				),
			};
		} else if (data.kind === 'page') {
			const { location, limits } = data;
			const sheet = workbook?.Sheets[location.sheet];
			if (!sheet) throw new Error('Worksheet is unavailable');
			result = {
				kind: 'page',
				id: data.id,
				sheet: location.sheet,
				page: pageFor(sheet, location.rowOffset, location.columnOffset, limits),
			};
		} else {
			if (!workbook) throw new Error('Workbook is unavailable');
			const generation = ++searchGeneration;
			const found = await search(workbook, data, generation);
			if (!found || generation !== searchGeneration) return;
			result = { kind: 'search', id: data.id, ...found };
		}
	} catch (error) {
		result = {
			id: data.id,
			kind:
				data.kind === 'search'
					? 'searchFailed'
					: error instanceof Error && error.message === 'OFFICE_PREVIEW_TOO_LARGE'
						? 'tooLarge'
						: 'failed',
		};
	}
	self.postMessage(result);
});
