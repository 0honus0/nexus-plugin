<script setup lang="ts">
	import { Server } from '@lucide/vue';
	import { computed, onMounted } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { UiActionCard } from 'nexus-terminal/browser/ui';
	import type { PluginApplicationTileProps } from 'nexus-terminal/browser';
	import { readWithRetry } from '../../../../shared/browser/async/read-with-retry.mjs';
	import { ConnectionTypeSchema } from '../shared/connection-types';
	import type { ConnectionsClient } from './connections-client-api.js';
	import { messages } from './messages.js';

	const props = defineProps<PluginApplicationTileProps & { runtime: ConnectionsClient }>();
	const { t, n } = useI18n({ useScope: 'local', messages });

	const { catalog, loaded } = props.runtime;
	const saved = computed(() => catalog.value.connections.length);
	const savedCount = computed(() => formatCount(saved.value));
	const size = computed(() => `${props.size.columns}x${props.size.rows}`);
	const shape = computed(() => {
		const { columns, rows } = props.size;
		if (rows === 1) return columns === 1 ? 'compact' : 'wide';
		return columns === 1 ? 'tall' : 'large';
	});

	const groups = computed(() => {
		const counts = { ssh: 0, rdp: 0, vnc: 0 };
		for (const { type } of catalog.value.connections) counts[type]++;
		return ConnectionTypeSchema.options.map((type) => ({ type, count: counts[type] }));
	});

	const arcs = computed(() => {
		const visible = groups.value.filter(({ count }) => count > 0);
		const gap = 5.5;
		const circumference = 100 - visible.length * gap;
		let offset = gap / 2;
		return visible.map(({ type, count }) => {
			const length = (circumference * count) / saved.value;
			const arc = { type, length, offset };
			offset += length + gap;
			return arc;
		});
	});

	function formatCount(count: number) {
		if (!loaded.value) return '—';
		return count < 1000 ? n(count) : n(count, { notation: 'compact', maximumFractionDigits: 0 });
	}

	onMounted(() => {
		if (loaded.value) return;
		const { signal } = props.view;
		void readWithRetry(props.context.app.log, signal, 'CONNECTIONS_CATALOG_UNAVAILABLE', () =>
			props.runtime.refresh(signal),
		);
	});
</script>

<template>
	<UiActionCard
		class="connections-tile"
		:data-shape="shape"
		:data-size="size"
		:label="t('title')"
		:title="t('title') + ' · ' + (loaded ? n(saved) : '—') + ' ' + t('tile.saved')"
		@click="open"
	>
		<span class="connections-tile__info">
			<span class="connections-tile__identity">
				<span class="connections-tile__icon"><Server aria-hidden="true" /></span>
				<span class="connections-tile__title">{{ t('title') }}</span>
			</span>
			<span class="connections-tile__groups">
				<span v-for="group in groups" :key="group.type" class="connections-tile__group" :data-type="group.type">
					<strong :title="loaded ? n(group.count) : undefined">{{ formatCount(group.count) }}</strong>
					<span>{{ t('types.' + group.type) }}</span>
				</span>
			</span>
		</span>
		<span class="connections-tile__ring">
			<svg class="connections-tile__arcs" viewBox="0 0 100 100" aria-hidden="true">
				<g transform="rotate(-90 50 50)">
					<circle v-if="!arcs.length" class="connections-tile__track" cx="50" cy="50" r="44" />
					<circle
						v-for="{ type, length, offset } in arcs"
						:key="type"
						class="connections-tile__arc"
						:data-type="type"
						cx="50"
						cy="50"
						r="44"
						pathLength="100"
						:stroke-dasharray="length + ' ' + (100 - length)"
						:stroke-dashoffset="-offset"
					/>
				</g>
			</svg>
			<span class="connections-tile__total">
				<strong :style="{ '--count-characters': savedCount.length }">{{ savedCount }}</strong>
				<span>{{ t('tile.saved') }}</span>
			</span>
		</span>
	</UiActionCard>
</template>

<style scoped>
	/*!
	 * Copyright 2014 The Nunito Project Authors (https://github.com/googlefonts/nunito)
	 *
	 * This Font Software is licensed under the SIL Open Font License, Version 1.1.
	 * This license is copied below, and is also available with a FAQ at:
	 * http://scripts.sil.org/OFL
	 *
	 *
	 * -----------------------------------------------------------
	 * SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
	 * -----------------------------------------------------------
	 *
	 * PREAMBLE
	 * The goals of the Open Font License (OFL) are to stimulate worldwide
	 * development of collaborative font projects, to support the font creation
	 * efforts of academic and linguistic communities, and to provide a free and
	 * open framework in which fonts may be shared and improved in partnership
	 * with others.
	 *
	 * The OFL allows the licensed fonts to be used, studied, modified and
	 * redistributed freely as long as they are not sold by themselves. The
	 * fonts, including any derivative works, can be bundled, embedded,
	 * redistributed and/or sold with any software provided that any reserved
	 * names are not used by derivative works. The fonts and derivatives,
	 * however, cannot be released under any other type of license. The
	 * requirement for fonts to remain under this license does not apply
	 * to any document created using the fonts or their derivatives.
	 *
	 * DEFINITIONS
	 * "Font Software" refers to the set of files released by the Copyright
	 * Holder(s) under this license and clearly marked as such. This may
	 * include source files, build scripts and documentation.
	 *
	 * "Reserved Font Name" refers to any names specified as such after the
	 * copyright statement(s).
	 *
	 * "Original Version" refers to the collection of Font Software components as
	 * distributed by the Copyright Holder(s).
	 *
	 * "Modified Version" refers to any derivative made by adding to, deleting,
	 * or substituting -- in part or in whole -- any of the components of the
	 * Original Version, by changing formats or by porting the Font Software to a
	 * new environment.
	 *
	 * "Author" refers to any designer, engineer, programmer, technical
	 * writer or other person who contributed to the Font Software.
	 *
	 * PERMISSION & CONDITIONS
	 * Permission is hereby granted, free of charge, to any person obtaining
	 * a copy of the Font Software, to use, study, copy, merge, embed, modify,
	 * redistribute, and sell modified and unmodified copies of the Font
	 * Software, subject to the following conditions:
	 *
	 * 1) Neither the Font Software nor any of its individual components,
	 * in Original or Modified Versions, may be sold by itself.
	 *
	 * 2) Original or Modified Versions of the Font Software may be bundled,
	 * redistributed and/or sold with any software, provided that each copy
	 * contains the above copyright notice and this license. These can be
	 * included either as stand-alone text files, human-readable headers or
	 * in the appropriate machine-readable metadata fields within text or
	 * binary files as long as those fields can be easily viewed by the user.
	 *
	 * 3) No Modified Version of the Font Software may use the Reserved Font
	 * Name(s) unless explicit written permission is granted by the corresponding
	 * Copyright Holder. This restriction only applies to the primary font name as
	 * presented to the users.
	 *
	 * 4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
	 * Software shall not be used to promote, endorse or advertise any
	 * Modified Version, except to acknowledge the contribution(s) of the
	 * Copyright Holder(s) and the Author(s) or with their explicit written
	 * permission.
	 *
	 * 5) The Font Software, modified or unmodified, in part or in whole,
	 * must be distributed entirely under this license, and must not be
	 * distributed under any other license. The requirement for fonts to
	 * remain under this license does not apply to any document created
	 * using the Font Software.
	 *
	 * TERMINATION
	 * This license becomes null and void if any of the above conditions are
	 * not met.
	 *
	 * DISCLAIMER
	 * THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
	 * EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
	 * MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
	 * OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
	 * COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
	 * INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
	 * DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
	 * FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
	 * OTHER DEALINGS IN THE FONT SOFTWARE.
	 */
	@font-face {
		font-family: 'Nunito';
		font-style: normal;
		font-weight: 600 800;
		font-display: swap;
		src: url('./nunito-numerals.woff2') format('woff2');
		unicode-range: U+0030-0039;
	}

	.connections-tile {
		--_cover-edge: #adc6e8;
		--_ring-surface: #e8f2ff;
		--_ring-track: #b4ccec;
		--_ssh: #8152c9;
		--_rdp: #216dcb;
		--_vnc: #087f76;
		--ui-action-card-background: linear-gradient(
			150deg,
			light-dark(#eff7ff, #1d304e),
			light-dark(#d9e9fc, #2b446b)
		);
		--_ink: light-dark(#1d365c, #ebf4ff);
		--_muted: light-dark(#46628a, #b3cae8);
		--ui-action-card-text: var(--_ink);
		box-shadow: inset 0 0 0 1px var(--_cover-edge);
	}

	:where([data-ui-desktop-style='glass']) .connections-tile {
		--ui-action-card-background: linear-gradient(
			150deg,
			light-dark(rgba(236, 248, 255, 0.58), rgba(34, 68, 122, 0.52)),
			light-dark(rgba(202, 228, 255, 0.42), rgba(26, 52, 96, 0.46))
		);
	}

	:where([data-ui-desktop-style='ceramic']) .connections-tile {
		--ui-action-card-background: linear-gradient(
			155deg,
			light-dark(#ffffff, #1d2330),
			light-dark(#f2f7fe, #1f2b3e)
		);
		--_ink: light-dark(#1f2b42, #edf3fc);
		--_muted: light-dark(#556682, #9eb2cf);
	}

	:where([data-ui-desktop-style='cream']) .connections-tile {
		--ui-action-card-background: linear-gradient(
			150deg,
			light-dark(#f2f3f5, #222c38),
			light-dark(#e4e8ee, #2c394a)
		);
		--_ink: light-dark(#273444, #ecf2f9);
		--_muted: light-dark(#5c6b7c, #b2c3d8);
	}

	:where([data-ui-mode='dark']:not([data-ui-theme-mode='light']), [data-ui-theme-mode='dark']) .connections-tile {
		--_cover-edge: #446597;
		--_ring-surface: #20385a;
		--_ring-track: #415f89;
		--_ssh: #c49aff;
		--_rdp: #76baff;
		--_vnc: #57d8c7;
	}

	.connections-tile :deep([data-ui-part='action-card-content']) {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		align-items: center;
		gap: clamp(5px, 6cqmin, 13px);
		padding: clamp(7px, 8cqmin, 17px);
	}

	.connections-tile__info {
		display: grid;
		min-width: 0;
		gap: clamp(5px, 8cqmin, 17px);
	}

	.connections-tile__identity {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: clamp(4px, 5cqmin, 8px);
		min-width: 0;
	}

	.connections-tile__icon {
		--_icon-size: clamp(17px, 24cqmin, 35px);
		display: grid;
		width: var(--_icon-size);
		height: var(--_icon-size);
		flex: none;
		place-items: center;
		border: 1px solid color-mix(in srgb, var(--_ink) 13%, transparent);
		border-radius: clamp(5px, 8cqmin, 10px);
		background: color-mix(in srgb, var(--_ink) 10%, transparent);
	}

	.connections-tile__icon svg {
		width: 66%;
		height: 66%;
	}

	.connections-tile__title {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: clamp(11px, 9cqi, 16px);
		font-weight: 620;
		line-height: 1.2;
	}

	.connections-tile__ring {
		--_ring-size: min(43cqi, 63cqb, 145px);
		--_total-size: clamp(17px, 20cqmin, 43px);
		position: relative;
		display: grid;
		inline-size: var(--_ring-size);
		block-size: var(--_ring-size);
		place-items: center;
		align-self: center;
		justify-self: center;
		border-radius: 50%;
	}

	.connections-tile__ring::before {
		position: absolute;
		inset: 11%;
		border-radius: inherit;
		background: var(--_ring-surface);
		content: '';
	}

	.connections-tile__arcs {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		fill: none;
		stroke-width: 7.4;
		stroke-linecap: round;
	}

	.connections-tile__track {
		stroke: var(--_ring-track);
	}

	.connections-tile__arc {
		stroke: var(--_metric);
	}

	.connections-tile [data-type='ssh'] {
		--_metric: var(--_ssh);
	}

	.connections-tile [data-type='rdp'] {
		--_metric: var(--_rdp);
	}

	.connections-tile [data-type='vnc'] {
		--_metric: var(--_vnc);
	}

	.connections-tile__total,
	.connections-tile__group {
		display: grid;
		justify-items: center;
		min-width: 0;
	}

	.connections-tile__total {
		position: relative;
		gap: 3px;
		white-space: nowrap;
	}

	.connections-tile__total strong,
	.connections-tile__group strong {
		font-family: 'Nunito', var(--ui-font-family, system-ui);
		font-weight: 800;
		line-height: 1;
		font-variant-numeric: tabular-nums;
	}

	.connections-tile__total strong {
		font-size: min(var(--_total-size), calc(var(--_ring-size) * 1.14 / max(2.8, var(--count-characters))));
	}

	.connections-tile__total > span,
	.connections-tile__group > span {
		color: var(--_muted);
		font-size: clamp(9px, 8cqmin, 12px);
		line-height: 1.2;
		white-space: nowrap;
	}

	.connections-tile__groups {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		justify-self: center;
		width: min(100%, 165px);
		gap: clamp(2px, 3cqmin, 8px);
	}

	.connections-tile__group {
		gap: 4px;
	}

	.connections-tile__group strong {
		color: color-mix(in srgb, var(--_metric) 64%, var(--_ink));
		font-size: clamp(13px, 15cqmin, 30px);
	}

	.connections-tile:is([data-shape='compact'], [data-shape='tall']) :deep([data-ui-part='action-card-content']) {
		grid-template-columns: minmax(0, 1fr);
		grid-template-rows: auto minmax(0, 1fr);
	}

	.connections-tile[data-shape='compact'] .connections-tile__ring {
		--_ring-size: min(65cqi, 54cqb);
		--_total-size: clamp(13px, 18cqmin, 23px);
	}

	.connections-tile[data-shape='compact'] .connections-tile__total {
		gap: 1px;
	}

	.connections-tile[data-shape='compact'] .connections-tile__total > span {
		font-size: clamp(7px, 8cqmin, 9px);
	}

	.connections-tile[data-shape='tall'] .connections-tile__ring {
		--_ring-size: min(86cqi, 44cqb, 103px);
	}

	.connections-tile[data-shape='large'] :deep([data-ui-part='action-card-content']) {
		padding: clamp(9px, 6cqmin, 18px);
	}

	.connections-tile[data-shape='large'] .connections-tile__icon {
		--_icon-size: clamp(22px, 19cqmin, 36px);
	}

	@container (max-width: 86px) {
		.connections-tile__identity {
			gap: 3px;
		}

		.connections-tile .connections-tile__icon {
			--_icon-size: 15px;
		}

		.connections-tile__group > span {
			font-size: 8px;
		}
	}

	@container (max-width: 210px) {
		.connections-tile[data-shape='wide'] .connections-tile__title {
			font-size: 11px;
		}
	}

	@container (max-width: 284px) {
		.connections-tile[data-shape='large'] :deep([data-ui-part='action-card-content']) {
			grid-template-columns: minmax(0, 1fr);
			grid-template-rows: auto minmax(0, 1fr);
		}

		.connections-tile[data-shape='large'] .connections-tile__info {
			gap: 6px;
		}

		.connections-tile[data-shape='large'] .connections-tile__icon {
			--_icon-size: 22px;
		}

		.connections-tile[data-shape='large'] .connections-tile__group strong {
			font-size: clamp(13px, 9cqmin, 21px);
		}
	}

	.connections-tile[data-size='1x2'] .connections-tile__identity {
		justify-content: flex-start;
	}

	.connections-tile[data-shape='wide'] :deep([data-ui-part='action-card-content']) {
		--_side-size: min(18cqi, 56cqb, 60px);
		grid-template-columns: auto minmax(0, 1fr) auto;
		grid-template-rows: minmax(0, 1fr) auto auto minmax(0, 1fr);
		row-gap: 0;
	}

	.connections-tile[data-shape='wide'] :is(.connections-tile__info, .connections-tile__identity) {
		display: contents;
	}

	.connections-tile[data-shape='wide'] .connections-tile__icon {
		--_icon-size: var(--_side-size);
		grid-row: 1 / -1;
		grid-column: 1;
	}

	.connections-tile[data-shape='wide'] .connections-tile__title {
		grid-area: 2 / 2;
	}

	.connections-tile[data-shape='wide'] .connections-tile__groups {
		grid-area: 3 / 2;
		justify-self: start;
		margin-block-start: 6px;
	}

	.connections-tile[data-shape='wide'] .connections-tile__group {
		justify-items: start;
	}

	.connections-tile[data-shape='wide'] .connections-tile__ring {
		--_ring-size: var(--_side-size);
		grid-row: 1 / -1;
		grid-column: 3;
	}

	.connections-tile[data-shape='wide'] .connections-tile__total {
		gap: 1px;
	}

	.connections-tile[data-shape='wide'] .connections-tile__total > span {
		font-size: clamp(7px, 8cqmin, 9px);
	}

	@container (max-width: 176px) {
		.connections-tile[data-shape='wide'] .connections-tile__icon {
			display: none;
		}
		.connections-tile[data-shape='wide'] :deep([data-ui-part='action-card-content']) {
			grid-template-columns: minmax(0, 1fr) auto;
		}
		.connections-tile[data-shape='wide'] :is(.connections-tile__title, .connections-tile__groups) {
			grid-column: 1;
		}
		.connections-tile[data-shape='wide'] .connections-tile__ring {
			grid-column: 2;
		}
	}

	.connections-tile[data-size='2x1'] :deep([data-ui-part='action-card-content']) {
		grid-template-columns: minmax(0, 52cqi) auto;
		grid-template-rows: auto;
		place-content: safe center;
		column-gap: clamp(8px, 10cqmin, 15px);
	}

	.connections-tile[data-size='2x1'] .connections-tile__info {
		display: grid;
		align-self: stretch;
		align-content: space-between;
		gap: clamp(4px, 7cqmin, 9px);
	}

	.connections-tile[data-size='2x1'] .connections-tile__identity {
		display: flex;
		justify-content: flex-start;
		gap: clamp(4px, 5cqmin, 6px);
	}

	.connections-tile[data-size='2x1'] .connections-tile__icon {
		--_icon-size: clamp(16px, 20cqmin, 24px);
		display: grid;
	}

	.connections-tile[data-size='2x1'] .connections-tile__title {
		font-size: clamp(12px, 8cqi, 18px);
	}

	.connections-tile[data-size='2x1'] .connections-tile__groups {
		grid-area: auto;
		margin-block-start: 0;
		column-gap: clamp(5px, 8cqmin, 12px);
	}

	.connections-tile[data-size='2x1'] .connections-tile__group strong {
		font-size: clamp(14px, 17cqmin, 20px);
	}

	.connections-tile[data-size='2x1'] .connections-tile__group > span {
		font-size: clamp(9px, 5.5cqi, 11px);
	}

	.connections-tile[data-size='2x1'] .connections-tile__ring {
		--_ring-size: min(35cqi, 74cqb, 86px);
		grid-column: 2;
	}

	.connections-tile:is([data-size='2x2'], [data-size='2x3']) :deep([data-ui-part='action-card-content']) {
		grid-template-columns: minmax(0, 1fr);
		grid-template-rows: auto minmax(0, 1fr) auto;
		gap: clamp(6px, 3cqb, 12px);
	}

	.connections-tile:is([data-size='2x2'], [data-size='2x3']) .connections-tile__info {
		display: contents;
	}

	.connections-tile:is([data-size='2x2'], [data-size='2x3']) .connections-tile__identity {
		grid-row: 1;
		justify-content: flex-start;
	}

	.connections-tile:is([data-size='2x2'], [data-size='2x3']) .connections-tile__ring {
		--_ring-size: min(69cqi, 43cqb, 132px);
		grid-row: 2;
	}

	.connections-tile:is([data-size='2x2'], [data-size='2x3']) .connections-tile__groups {
		grid-row: 3;
	}

	.connections-tile:is([data-size='2x2'], [data-size='2x3']) .connections-tile__group strong {
		font-size: clamp(14px, 11cqmin, 26px);
	}

	.connections-tile:is([data-size='2x2'], [data-size='2x3']) .connections-tile__icon {
		--_icon-size: clamp(19px, 12cqmin, 27px);
	}

	.connections-tile:is([data-size='3x2'], [data-size='3x3']) .connections-tile__identity {
		flex-wrap: wrap;
	}

	.connections-tile:is([data-size='3x2'], [data-size='3x3']) .connections-tile__title {
		font-size: clamp(18px, 6.8cqi, 25px);
	}

	.connections-tile:is([data-size='3x2'], [data-size='3x3']) .connections-tile__ring {
		--_ring-size: min(37cqi, 56cqb, 126px);
	}

	.connections-tile:is([data-size='3x2'], [data-size='3x3']) .connections-tile__total > span {
		font-size: min(8cqmin, calc(var(--_ring-size) * 0.15), 12px);
	}

	@container (max-width: 284px) {
		.connections-tile:is([data-size='3x2'], [data-size='3x3']) .connections-tile__ring {
			--_ring-size: min(42cqi, 39cqb, 94px);
		}
	}
</style>
