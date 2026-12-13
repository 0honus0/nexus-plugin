import assert from 'node:assert/strict';
import test from 'node:test';
import {
	formatStatusCapacity,
	formatStatusPercent,
	formatStatusRate,
} from '../src/browser/status/status-formatting.ts';

test('missing measurements stay distinct from zero in both network displays', () => {
	for (const missing of [undefined, NaN, Infinity]) {
		assert.equal(formatStatusRate(missing), '—');
		assert.equal(formatStatusRate(missing, 'compact'), '—');
		assert.equal(formatStatusPercent(missing), null);
		assert.equal(formatStatusCapacity('memory', 0, missing), undefined);
		assert.equal(formatStatusCapacity('disk', missing, 0), undefined);
	}
	assert.equal(formatStatusPercent(0), '0.0%');
	assert.equal(formatStatusRate(0), '0 B/s');
	assert.equal(formatStatusRate(0, 'compact'), '0B/s');
});

test('rate labels and chart tooltips share binary thresholds and rounding', () => {
	for (const [bytes, label, tooltip] of [
		[1023, '1023B/s', '1023 B/s'],
		[1024, '1.0K/s', '1.0 KB/s'],
		[1.5 * 1024 ** 2, '1.5M/s', '1.5 MB/s'],
		[1024 ** 3, '1.0G/s', '1.0 GB/s'],
	]) {
		assert.equal(formatStatusRate(bytes, 'compact'), label);
		assert.equal(formatStatusRate(bytes), tooltip);
	}
});

test('capacity uses the remote byte values and selects one unit for both numbers', () => {
	const mib = 1024 ** 2;
	assert.deepEqual(formatStatusCapacity('memory', 100 * mib, 512 * mib), { used: '100', total: '512', unit: 'MB' });
	assert.deepEqual(formatStatusCapacity('memory', 512 * mib, 1024 * mib), { used: '0.5', total: '1.0', unit: 'GB' });
	assert.deepEqual(formatStatusCapacity('disk', 256 * mib, 512 * mib), { used: '0.3', total: '0.5', unit: 'GB' });
	assert.deepEqual(formatStatusCapacity('swap', 0, 0), { used: '0', total: '0', unit: 'GB' });
	assert.deepEqual(formatStatusCapacity('swap', 0, 256 * mib), { used: '0', total: '256', unit: 'MB' });
});
