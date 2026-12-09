import { it, expect } from 'vitest';
import { LinuxStatusParser } from '../src/node/linux-status-parser';
import { statusSample } from './status-sample';
it('preserves byte units and computes CPU/network deltas only after a baseline', () => {
	const parser = new LinuxStatusParser();
	const first = parser.parse(statusSample(0), 1000);
	expect(first.cpuPercent).toBeUndefined();
	expect(first.netRxRate).toBeUndefined();
	expect(first.memTotal).toBe(8 * 1024 ** 3);
	expect(first.memPercent).toBe(25);
	expect(first.diskPercent).toBe(40);
	const next = parser.parse(statusSample(1), 4000);
	expect(next.cpuPercent).toBe(40);
	expect(next.netRxRate).toBe(2000);
	expect(next.netTxRate).toBe(1000);
	expect(parser.parse(statusSample(2, 'ens3'), 7000).netRxRate).toBeUndefined();
	expect(parser.parse(statusSample(0, 'ens3'), 10000).netRxRate).toBeUndefined();
	parser.clear();
	expect(parser.parse(statusSample(3), 13000).cpuPercent).toBeUndefined();
	expect(() => parser.parse('untrusted remote output')).toThrow('REMOTE_TOOLS_STATUS_UNAVAILABLE');
});

it('does not calculate network speed across a missing interface sample', () => {
	const parser = new LinuxStatusParser();
	parser.parse(statusSample(0), 1000);
	const missing = statusSample(1).replace(/^eth0:.*$/m, '');
	expect(parser.parse(missing, 2000).netRxRate).toBeUndefined();
	const resumed = parser.parse(statusSample(2), 3000);
	expect(resumed.netRxRate).toBeUndefined();
	expect(resumed.netTxRate).toBeUndefined();
	expect(parser.parse(statusSample(3), 4000).netRxRate).toBe(6000);
});

it('samples the active default route with the lowest metric and resets rates when the route changes', () => {
	const parser = new LinuxStatusParser();

	const sample = (step: number, primary: string) => {
		const preferred = primary === 'eth1' ? 5 : 500;
		return statusSample(step)
			.replace(
				'Iface Destination Gateway Flags\neth0 00000000 0100000A 0003',
				[
					'Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT',
					'eth0 00000000 0100000A 0003 0 0 100 00000000 0 0 0',
					`eth1 00000000 0100000B 0003 0 0 ${preferred} 00000000 0 0 0`,
					'eth2 00000000 0100000C 0002 0 0 0 00000000 0 0 0',
				].join('\n'),
			)
			.concat(
				`eth1: ${20000 + step * 1000} 0 0 0 0 0 0 0 ${10000 + step * 500} 0 0 0 0 0 0 0\n`,
				'eth2: 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n',
			);
	};

	expect(parser.parse(sample(0, 'eth1'), 1000).netInterface).toBe('eth1');
	expect(parser.parse(sample(1, 'eth1'), 2000)).toMatchObject({ netRxRate: 1000, netTxRate: 500 });
	const switched = parser.parse(sample(2, 'eth0'), 3000);
	expect(switched.netInterface).toBe('eth0');
	expect(switched.netRxRate).toBeUndefined();
	expect(parser.parse(sample(3, 'eth0'), 4000)).toMatchObject({ netRxRate: 6000, netTxRate: 3000 });
});
