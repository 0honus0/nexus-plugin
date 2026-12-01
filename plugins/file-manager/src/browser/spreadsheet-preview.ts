export interface SpreadsheetLocation {
	sheet: string;
	rowOffset: number;
	columnOffset: number;
}

export interface SpreadsheetPage {
	rows: { number: number; cells: { text: string; numeric: boolean }[] }[];
	columns: { label: string; width: number }[];
	rowOffset: number;
	columnOffset: number;
	totalRows: number;
	totalColumns: number;
}

export interface SpreadsheetLimits {
	rows: number;
	maxColumns: number;
}

export type SpreadsheetSource = { bytes: ArrayBuffer; extension: 'xls' | 'xlsx' } | { text: string };

export type SpreadsheetMatch = { sheet: string; row: number; column: number };

export type SpreadsheetRequest =
	| { kind: 'open'; id: number; source: SpreadsheetSource; location: SpreadsheetLocation; limits: SpreadsheetLimits }
	| { kind: 'page'; id: number; location: SpreadsheetLocation; limits: SpreadsheetLimits }
	| { kind: 'search'; id: number; query: string; maxColumns: number }
	| { kind: 'cancelSearch' };

export type SpreadsheetResponse =
	| { kind: 'opened'; id: number; sheets: string[]; sheet: string; page: SpreadsheetPage }
	| { kind: 'page'; id: number; sheet: string; page: SpreadsheetPage }
	| { kind: 'search'; id: number; matches: SpreadsheetMatch[]; truncated: boolean }
	| { kind: 'searchFailed' | 'failed' | 'tooLarge'; id: number };

export const spreadsheetColumns = 24;

export const spreadsheetMaximumColumns = 200;

export const spreadsheetDefaultLimits: SpreadsheetLimits = { rows: 50, maxColumns: 100 };
