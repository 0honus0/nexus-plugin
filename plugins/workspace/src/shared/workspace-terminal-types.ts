import { z } from 'zod';

export const terminalFontFamily = 'Consolas, "Courier New", monospace, "Microsoft YaHei", "微软雅黑"';

export const defaultTerminalFontSize = 14;

export const TerminalFontSizeSchema = z.number().int().min(8).max(40);

const TerminalFontSizesSchema = z.strictObject({
	compact: TerminalFontSizeSchema,
	wide: TerminalFontSizeSchema,
});

const color = z.string().regex(/^#[0-9a-f]{6}$/i);

/** Workspace-owned display preferences. Width profiles describe available app space, never device identity. */
export const TerminalDisplaySchema = z.strictObject({
	fontFamily: z.string().trim().min(1).max(500).default(terminalFontFamily),
	fontSizes: TerminalFontSizesSchema.default(() => ({
		compact: defaultTerminalFontSize,
		wide: defaultTerminalFontSize,
	})),
	stroke: z
		.strictObject({
			enabled: z.boolean().default(false),
			width: z.number().finite().min(0).max(2).default(0.5),
			color: color.default('#000000'),
		})
		.prefault({}),
	shadow: z
		.strictObject({
			enabled: z.boolean().default(false),
			offsetX: z.number().finite().min(-10).max(10).default(0),
			offsetY: z.number().finite().min(-10).max(10).default(1),
			blur: z.number().finite().min(0).max(20).default(2),
			color: color.default('#000000'),
		})
		.prefault({}),
});

export type TerminalDisplay = z.infer<typeof TerminalDisplaySchema>;
