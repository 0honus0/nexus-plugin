<script setup lang="ts">
	import './fingerprint-dialog.css';

	const props = defineProps<{ rows: readonly { label: string; value: string }[]; splitOctets?: boolean }>();

	function digest(value: string): string {
		return value.replace(/^SHA256:/u, '').replaceAll(':', '');
	}

	function lines(value: string): readonly string[][] {
		const text = digest(value);
		const midpoint = Math.ceil(text.length / 2);
		return [text.slice(0, midpoint), text.slice(midpoint)].map((part) =>
			props.splitOctets ? (part.match(/.{1,8}/gu) ?? []) : [part],
		);
	}

	function copyFingerprint(event: ClipboardEvent, value: string): void {
		const selected = window.getSelection()?.toString().replace(/\s+/gu, '');
		if (selected !== digest(value) || !event.clipboardData) return;
		event.clipboardData.setData('text/plain', value);
		event.preventDefault();
	}
</script>

<template>
	<dl class="fingerprint-rows" :class="{ 'fingerprint-rows--octets': splitOctets }">
		<div v-for="{ label, value } in rows" :key="label" class="fingerprint-rows__entry">
			<dt>{{ label }}<span class="fingerprint-rows__algorithm">SHA-256</span></dt>
			<dd data-ui-selection="text">
				<code :aria-label="value" @copy="copyFingerprint($event, value)">
					<span v-for="(line, index) in lines(value)" :key="index" class="fingerprint-rows__line">
						<span v-for="(chunk, position) in line" :key="position">{{ chunk }}</span>
					</span>
				</code>
			</dd>
		</div>
	</dl>
</template>

<style scoped>
	.fingerprint-rows {
		container-type: inline-size;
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
		display: block;
		color: var(--ui-text);
		font-family: var(--ui-font-mono, 'Cascadia Mono', 'SFMono-Regular', Consolas, 'Liberation Mono', monospace);
		font-size: 13px;
		font-weight: 500;
		line-height: 1.55;
		user-select: text;
		overflow-wrap: anywhere;
	}
	.fingerprint-rows__line {
		display: block;
	}
	@container (width < 440px) {
		.fingerprint-rows:not(.fingerprint-rows--octets) .fingerprint-rows__entry:first-child:not(:last-child) {
			border-color: color-mix(in srgb, var(--ui-primary) 24%, var(--ui-border));
			background: color-mix(in srgb, var(--ui-primary) 7%, var(--ui-surface));
		}
		.fingerprint-rows:not(.fingerprint-rows--octets) code {
			container-type: inline-size;
			font-variant-ligatures: none;
		}
		.fingerprint-rows:not(.fingerprint-rows--octets) .fingerprint-rows__line {
			text-align: center;
			font-size: clamp(10px, calc(100cqi / 15), 15px);
			font-weight: 550;
			letter-spacing: 0.04em;
			line-height: 1.45;
		}
	}
	.fingerprint-rows--octets code {
		container-type: inline-size;
	}
	.fingerprint-rows--octets .fingerprint-rows__line {
		display: flex;
		gap: clamp(3px, 1.7cqi, 7px);
		font-size: clamp(10px, calc(100cqi / 21.5), 13px);
	}
	@container (min-width: 440px) {
		.fingerprint-rows__entry {
			grid-template-columns: max-content minmax(0, 1fr);
			align-items: center;
			column-gap: 16px;
		}
		.fingerprint-rows dt {
			flex-direction: column;
			gap: 2px;
		}
		.fingerprint-rows:not(.fingerprint-rows--octets) .fingerprint-rows__line {
			display: inline;
		}
	}
</style>
