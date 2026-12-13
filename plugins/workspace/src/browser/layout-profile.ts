import { LayoutProfiles, type LayoutProfile } from '../shared/layout-types';

export function resolveLayoutProfile(width: number, height: number): LayoutProfile {
	// The wide preset stacks status and commands and needs room for both.
	return width >= LayoutProfiles.wide.minWidth && height >= 440 ? 'wide' : 'compact';
}
