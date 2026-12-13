export const formatStatusPercent = (value?: number): string | null => {
	if (value === undefined || !Number.isFinite(value)) return null;
	return `${Math.min(100, Math.max(0, value)).toFixed(1)}%`;
};

export function formatStatusCapacity(kind: 'memory' | 'swap' | 'disk', used?: number, total?: number) {
	if (used === undefined || total === undefined || !Number.isFinite(used) || !Number.isFinite(total)) return;
	if (kind === 'swap' && total === 0) return { used: '0', total: '0', unit: 'GB' };
	const gigabytes = kind === 'disk' || total >= 1024 ** 3;

	const format = (bytes: number) => (gigabytes ? (bytes / 1024 ** 3).toFixed(1) : (bytes / 1024 ** 2).toFixed(0));

	return { used: format(used), total: format(total), unit: gigabytes ? 'GB' : 'MB' };
}

export function formatStatusRate(bytesPerSecond?: number, mode: 'full' | 'compact' = 'full'): string {
	if (bytesPerSecond === undefined || !Number.isFinite(bytesPerSecond)) return '—';
	const value = Math.max(0, bytesPerSecond);
	const power = value >= 1024 ** 3 ? 3 : value >= 1024 ** 2 ? 2 : value >= 1024 ? 1 : 0;
	const amount = (value / 1024 ** power).toFixed(power ? 1 : 0);
	const prefix = ['', 'K', 'M', 'G'][power];
	return mode === 'compact' ? `${amount}${prefix || 'B'}/s` : `${amount} ${prefix}B/s`;
}

export const formatStatusRateAxis = (bytesPerSecond: number, unit: number): string => {
	const value = Math.max(0, Number.isFinite(bytesPerSecond) ? bytesPerSecond : 0);
	const suffix = unit === 1024 ** 3 ? 'G' : unit === 1024 ** 2 ? 'M' : unit === 1024 ? 'K' : '';
	return `${Number((value / unit).toFixed(2))}${suffix}`;
};
