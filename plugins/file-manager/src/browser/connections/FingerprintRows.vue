<script lang="ts">
	export interface IdentityRow {
		readonly label: string;
		readonly value: string;
	}
</script>

<script setup lang="ts">
	defineProps<{ rows: readonly IdentityRow[] }>();

	function digest(value: string): string {
		return value.replace(/^SHA256:/u, '').replaceAll(':', '');
	}

	function chunks(value: string): readonly string[] {
		return digest(value).match(/.{1,8}/gu) ?? [];
	}

	function copyFingerprint(event: ClipboardEvent, value: string): void {
		const selected = window.getSelection()?.toString().replace(/\s+/gu, '');
		if (selected !== digest(value) || !event.clipboardData) return;
		event.clipboardData.setData('text/plain', value);
		event.preventDefault();
	}
</script>

<template>
	<dl class="fingerprint-rows">
		<div v-for="{ label, value } in rows" :key="label" class="fingerprint-rows__entry">
			<dt>{{ label }}<span class="fingerprint-rows__algorithm">SHA-256</span></dt>
			<dd data-ui-selection="text">
				<code dir="ltr" :aria-label="value" @copy="copyFingerprint($event, value)">
					<span class="fingerprint-rows__groups">
						<span v-for="(chunk, index) in chunks(value)" :key="index">{{ chunk }}</span>
					</span>
				</code>
			</dd>
		</div>
	</dl>
</template>

<style scoped>
	.fingerprint-rows {
		display: grid;
		gap: 8px;
		margin: 0;
	}
	.fingerprint-rows__entry {
		display: grid;
		gap: 7px;
		min-width: 0;
		padding: 11px 13px;
		border: 1px solid var(--ui-border-subtle, var(--ui-border));
		border-radius: 12px;
		background: color-mix(in srgb, var(--ui-text) 3%, var(--ui-surface));
	}
	.fingerprint-rows dt {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: 5px;
		font-size: 12px;
		font-weight: 600;
	}
	.fingerprint-rows__algorithm {
		color: var(--ui-muted);
		font-size: 11px;
		font-weight: 500;
		white-space: nowrap;
	}
	.fingerprint-rows dd {
		min-width: 0;
		margin: 0;
	}
	.fingerprint-rows code {
		container-type: inline-size;
		display: block;
		color: var(--ui-text);
		font-family: var(--ui-font-mono, 'Cascadia Mono', 'SFMono-Regular', Consolas, 'Liberation Mono', monospace);
		font-size: 13px;
		font-weight: 500;
		font-variant-ligatures: none;
		line-height: 1.55;
		user-select: text;
		overflow-wrap: anywhere;
	}
	.fingerprint-rows__groups {
		display: grid;
		grid-template-columns: repeat(4, max-content);
		justify-content: center;
		gap: 3px 16px;
		letter-spacing: 0.025em;
		line-height: 1.65;
	}
	@container (width < 314px) {
		.fingerprint-rows__groups {
			grid-template-columns: repeat(2, max-content);
			column-gap: 22px;
		}
	}
</style>
