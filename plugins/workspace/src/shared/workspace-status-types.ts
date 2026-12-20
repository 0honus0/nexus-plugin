import { z } from 'zod';
import { ErrorDetailSchema } from './diagnostic-types.js';
import { ServerStatusSchema } from '@nexus-terminal/ssh-tools/ssh-tools-types';

export { ServerStatusSchema, type ServerStatus } from '@nexus-terminal/ssh-tools/ssh-tools-types';

export const StatusEventSchema = z.discriminatedUnion('type', [
	z.object({ type: z.literal('sample'), sample: ServerStatusSchema }),
	z.object({ type: z.literal('error'), error: ErrorDetailSchema }),
]);
