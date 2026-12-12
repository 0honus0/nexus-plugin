import { z } from 'zod';

const quantity = z.number().finite().nonnegative().optional();

const percent = z.number().finite().min(0).max(100).optional();

/** Memory and disk use bytes; network rates use bytes/second. Missing samples stay absent, never zero-filled. */
export const ServerStatusSchema = z.object({
	timestamp: z.number().finite(),
	cpuPercent: percent,
	memPercent: percent,
	swapPercent: percent,
	diskPercent: percent,
	memUsed: quantity,
	memTotal: quantity,
	swapUsed: quantity,
	swapTotal: quantity,
	diskUsed: quantity,
	diskTotal: quantity,
	netRxRate: quantity,
	netTxRate: quantity,
	osName: z.string().max(512).optional(),
	cpuModel: z.string().max(512).optional(),
	netInterface: z.string().max(128).optional(),
	loadAvg: z.array(z.number().finite().nonnegative()).length(3).optional(),
});

export type ServerStatus = z.infer<typeof ServerStatusSchema>;
