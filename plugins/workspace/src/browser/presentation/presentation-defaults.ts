import type { LayoutProfile } from '../../shared/layout-types.js';
import type { PresentationProfile } from './presentation-types';

/** Only this table chooses positions, default visibility and tool placement for each available-width profile. */
export const presentationProfiles = {
	compact: {
		regions: ['terminal', 'files', 'commands', 'status'],
		initialRegions: ['terminal'],
		primary: 'terminal',
		direction: 'below',
		defaultScales: { status: 1.2 },
		tools: {
			files: { presentation: 'sheet', defaultOpen: false },
			commands: { presentation: 'sheet', defaultOpen: false },
			status: { presentation: 'sheet', defaultOpen: false },
			themes: { presentation: 'sheet', defaultOpen: false },
			keyboard: { presentation: 'bottom', defaultOpen: false, remember: true },
		},
	},
	wide: {
		regions: ['terminal', 'files', 'commands', 'status'],
		initialRegions: ['terminal', 'status', 'commands', 'files'],
		primary: 'terminal',
		direction: 'right',
		positions: {
			status: { reference: 'terminal', direction: 'left', width: 0.27 },
			commands: { reference: 'status', direction: 'below', height: 0.48 },
			files: { reference: 'terminal', direction: 'below', height: 0.36 },
		},
		tools: {
			themes: { presentation: 'sheet', defaultOpen: false },
			keyboard: { presentation: 'bottom', defaultOpen: false },
		},
	},
} satisfies Record<LayoutProfile, PresentationProfile>;
