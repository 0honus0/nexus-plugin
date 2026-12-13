<script setup lang="ts">
	import { computed, defineAsyncComponent, ref, nextTick, type Component } from 'vue';
	import {
		Cpu as CpuIcon,
		MemoryStick as MemoryIcon,
		ArrowDownUp as SwapIcon,
		HardDrive as DiskIcon,
		Activity,
		ArrowDown,
		ArrowUp,
		X,
	} from '@lucide/vue';
	import type { PluginContextApi } from 'nexus-terminal/browser';
	import type { WorkspaceI18n } from '../workspace-i18n';
	import { usePanePresentation } from '../presentation/pane-presentation';
	import { statusPresentation } from './status-presentation';
	import { useServerStatus } from './use-server-status';
	import StatusChartLoading from './StatusChartLoading.vue';
	import { formatStatusCapacity, formatStatusPercent, formatStatusRate } from './status-formatting';

	const StatusCharts = defineAsyncComponent({
		loader: () => import('./StatusTrend.vue'),

		loadingComponent: StatusChartLoading,
		delay: 120,
	});

	type ResourceMetric = 'cpu' | 'memory' | 'swap' | 'disk';
	type StatusMetric = ResourceMetric | 'network';

	const props = defineProps<{
		ctx: PluginContextApi;
		sessionId: string;
		enabled: boolean;
		connecting: boolean;
		host?: string;
		titleTarget?: HTMLElement;
		i18n: WorkspaceI18n;
	}>();
	const { t } = props.i18n;
	const monitor = useServerStatus(props);
	const scaleRoot = ref<HTMLElement>();
	const { scale: localScale, style: paneStyle } = usePanePresentation(scaleRoot, statusPresentation);
	const scaleStyle = computed(() => ({ ...paneStyle.value, '--status-scale': localScale.value }));
	const selectedMetric = ref<StatusMetric | null>(null);
	const historyRange = ref<1 | 5 | 10 | 30>(5);
	const ranges = [1, 5, 10, 30] as const;
	const hasVisibleData = computed(() => Boolean(monitor.current.value && !monitor.error.value));
	const loading = computed(() => props.connecting || monitor.loading.value);
	const awaitingSample = computed(() => loading.value && !hasVisibleData.value);

	async function copyHost() {
		if (!props.host) return;
		try {
			await navigator.clipboard.writeText(props.host);
			props.ctx.app.log.report({ level: 'info', code: 'WORKSPACE_HOST_COPIED', userVisible: true });
		} catch {
			props.ctx.app.log.report({
				level: 'warn',
				code: 'WORKSPACE_HOST_COPY_FAILED',
				userVisible: true,
			});
		}
	}

	async function closeTrend() {
		const key = selectedMetric.value;
		selectedMetric.value = null;
		await nextTick();
		scaleRoot.value
			?.querySelector<HTMLButtonElement>(`[data-status-metric="${key}"]`)
			?.focus({ preventScroll: true });
	}

	const normalizedPercent = (value?: number) => Math.round(Math.max(0, Math.min(100, Number(value) || 0)));

	const percent = (value?: number) => formatStatusPercent(value) ?? t('monitor.notAvailable');

	const metricName = (key: ResourceMetric) => {
		const label =
			key === 'cpu'
				? t('monitor.cpuPercent')
				: key === 'memory'
					? t('monitor.memPercent')
					: key === 'swap'
						? t('monitor.swapPercent')
						: t('monitor.diskPercent');
		return label.replace(/[:：]\s*$/, '');
	};

	const metricContext = (metric: { capacity?: ReturnType<typeof formatStatusCapacity>; load?: string }): string => {
		if (metric.capacity) {
			return `${metric.capacity.used} / ${metric.capacity.total} ${metric.capacity.unit}`;
		}
		return metric.load ? `${t('monitor.load')} ${metric.load}` : '';
	};

	const metricAriaLabel = (metric: {
		name: string;
		displayPercent: string;
		capacity?: ReturnType<typeof formatStatusCapacity>;
		load?: string;
	}): string => {
		const context = metricContext(metric);
		return context
			? `${metric.name} ${metric.displayPercent} ${context}`
			: `${metric.name} ${metric.displayPercent}`;
	};

	const metricColors = {
		cpu: 'var(--ui-app-blue)',
		memory: 'var(--ui-success)',
		swap: 'var(--ui-app-violet)',
		disk: 'var(--ui-app-slate)',
		network: 'var(--ui-app-cyan)',
	} as const;
	const metrics = computed<
		Array<{
			key: ResourceMetric;
			name: string;
			percent: number;
			displayPercent: string;
			capacity?: ReturnType<typeof formatStatusCapacity>;
			load?: string;
			color: string;
			icon: Component;
		}>
	>(() => {
		const status = monitor.current.value;
		const firstLoadAverage = status?.loadAvg?.[0];

		return [
			{
				key: 'cpu',
				name: metricName('cpu'),
				percent: normalizedPercent(status?.cpuPercent),
				displayPercent: percent(status?.cpuPercent),
				load:
					firstLoadAverage !== undefined && Number.isFinite(firstLoadAverage)
						? firstLoadAverage.toFixed(2)
						: undefined,
				color: metricColors.cpu,
				icon: CpuIcon,
			},
			{
				key: 'memory',
				name: metricName('memory'),
				percent: normalizedPercent(status?.memPercent),
				displayPercent: percent(status?.memPercent),
				capacity: formatStatusCapacity('memory', status?.memUsed, status?.memTotal),
				color: metricColors.memory,
				icon: MemoryIcon,
			},
			{
				key: 'swap',
				name: metricName('swap'),
				percent: normalizedPercent(status?.swapPercent),
				displayPercent: percent(status?.swapPercent),
				capacity: formatStatusCapacity('swap', status?.swapUsed, status?.swapTotal),
				color: metricColors.swap,
				icon: SwapIcon,
			},
			{
				key: 'disk',
				name: metricName('disk'),
				percent: normalizedPercent(status?.diskPercent),
				displayPercent: percent(status?.diskPercent),
				capacity: formatStatusCapacity('disk', status?.diskUsed, status?.diskTotal),
				color: metricColors.disk,
				icon: DiskIcon,
			},
		];
	});

	const selectedMetricColor = computed(() => metricColors[selectedMetric.value ?? 'cpu']);
	const metricKeys = {
		cpu: 'cpuPercent',
		memory: 'memPercent',
		swap: 'swapPercent',
		disk: 'diskPercent',
		network: 'network',
	} as const;
	const selectedMetricTitle = computed(() =>
		t('monitor.trend', { name: t('monitor.' + metricKeys[selectedMetric.value ?? 'cpu']) }),
	);
	const selectedMetricValue = computed(() => {
		const status = monitor.current.value;
		if (!status || !selectedMetric.value || selectedMetric.value === 'network') {
			return '';
		}
		return selectedMetric.value === 'cpu'
			? percent(status.cpuPercent)
			: selectedMetric.value === 'memory'
				? percent(status.memPercent)
				: selectedMetric.value === 'swap'
					? percent(status.swapPercent)
					: percent(status.diskPercent);
	});

	const selectMetric = (metric: StatusMetric) => {
		selectedMetric.value = selectedMetric.value === metric ? null : metric;
	};
</script>

<template>
	<section
		ref="scaleRoot"
		:data-status-scale="localScale.toFixed(2)"
		class="status-monitor workspace-status-viewport"
	>
		<div
			:style="scaleStyle"
			:data-status-scale="localScale.toFixed(2)"
			class="status-surface workspace-status-panel"
			:class="{ 'has-history': Boolean(selectedMetric), 'status-has-data': hasVisibleData }"
		>
			<section class="monitor-panel">
				<header v-show="!titleTarget" class="monitor-header workspace-panel-bar">
					<strong>{{ t('monitor.title') }}</strong>
					<Teleport :to="titleTarget" :disabled="!titleTarget">
						<button
							v-if="host"
							type="button"
							class="live-state host-button status-touch-target"
							:data-ui-tooltip="t('monitor.copyHost')"
							:aria-label="t('monitor.copyHost') + ': ' + host"
							@click="copyHost"
						>
							<i
								class="status-dot"
								:class="{ 'is-live': monitor.available.value }"
								aria-hidden="true"
							></i>
							<span class="host-name">{{ host }}</span>
						</button>
						<span v-else-if="monitor.available.value" class="live-state"
							><i class="status-dot is-live" aria-hidden="true"></i
							><span class="live-label">{{ t('monitor.live') }}</span></span
						>
					</Teleport>
				</header>
				<div
					v-if="awaitingSample"
					class="status-loading"
					role="status"
					aria-busy="true"
					:aria-label="t('monitor.loading')"
				>
					<div class="status-loading-list" aria-hidden="true">
						<div v-for="index in 4" :key="index" class="status-loading-card">
							<span class="status-loading-icon"></span>
							<span class="status-loading-copy">
								<span class="status-loading-line status-loading-line--title"></span>
								<span class="status-loading-line status-loading-line--detail"></span>
							</span>
							<span class="status-loading-reading"></span>
							<span class="status-loading-track"></span>
						</div>
						<div class="status-loading-card status-loading-card--network">
							<span class="status-loading-icon"></span>
							<span class="status-loading-copy">
								<span class="status-loading-line status-loading-line--title"></span>
							</span>
							<span class="status-loading-interface"></span>
							<span class="status-loading-traffic">
								<i></i>
								<i></i>
							</span>
						</div>
					</div>
				</div>
				<div v-else-if="monitor.error.value" class="empty-state">
					<div class="status-error-notice" role="status">
						{{ t('monitor.failed', { code: String(monitor.error.value.code) }) }}
					</div>
				</div>
				<div
					v-else-if="monitor.current.value"
					class="monitor-content"
					:class="{ 'has-history': Boolean(selectedMetric) }"
				>
					<div class="metric-list">
						<button
							v-for="metric in metrics"
							:key="metric.key"
							type="button"
							class="metric-row"
							:data-status-metric="metric.key"
							:class="{
								selected: selectedMetric === metric.key,
								warning: metric.percent >= 65 && metric.percent < 90,
								critical: metric.percent >= 90,
							}"
							:style="{ '--metric-accent': metric.color, '--metric-value': `${metric.percent}%` }"
							:aria-label="metricAriaLabel(metric)"
							:aria-pressed="selectedMetric === metric.key"
							:data-ui-tooltip="metricAriaLabel(metric)"
							@click="selectMetric(metric.key)"
						>
							<span class="metric-icon"><component :is="metric.icon" /></span>
							<span class="metric-body">
								<span class="metric-topline">
									<span class="metric-name">{{ metric.name }}</span>
									<span v-if="metric.capacity" class="metric-value">
										<b>{{ metric.capacity.used }}</b>
										<span>/ {{ metric.capacity.total }} {{ metric.capacity.unit }}</span>
									</span>
									<span v-else-if="metric.load" class="metric-value">
										<b>{{ metric.load }}</b><span>{{ t('monitor.load') }}</span>
									</span>
									<span class="metric-reading">{{ metric.displayPercent }}</span>
								</span>
								<span
									class="metric-track"
									:class="{ 'is-low': metric.percent < 24 }"
									aria-hidden="true"
								>
									<i :style="{ width: `${metric.percent}%` }"></i>
									<span class="metric-track-label">{{ metric.displayPercent }}</span>
								</span>
							</span>
						</button>

						<button
							type="button"
							class="metric-row network-row"
							data-status-metric="network"
							:class="{ selected: selectedMetric === 'network' }"
							:style="{ '--metric-accent': metricColors.network }"
							:aria-label="`${t('monitor.network')} ↑ ${formatStatusRate(monitor.current.value.netTxRate)} ↓ ${formatStatusRate(monitor.current.value.netRxRate)}`"
							:aria-pressed="selectedMetric === 'network'"
							:data-ui-tooltip="`${t('monitor.network')} ↑ ${formatStatusRate(monitor.current.value.netTxRate)} ↓ ${formatStatusRate(monitor.current.value.netRxRate)}`"
							@click="selectMetric('network')"
						>
							<span class="metric-icon"><Activity aria-hidden="true" /></span>
							<span class="metric-body">
								<span class="metric-topline">
									<span class="metric-name">{{ t('monitor.network') }}</span>
									<span v-if="monitor.current.value.netInterface" class="network-interface">{{
										monitor.current.value.netInterface
									}}</span>
								</span>
								<span class="network-reading">
									<span class="rate rate-up">
										<ArrowUp aria-hidden="true" />
										<b>{{ formatStatusRate(monitor.current.value.netTxRate, 'compact') }}</b>
									</span>
									<span class="rate rate-down">
										<ArrowDown aria-hidden="true" />
										<b>{{ formatStatusRate(monitor.current.value.netRxRate, 'compact') }}</b>
									</span>
								</span>
							</span>
						</button>
					</div>

					<section
						v-if="selectedMetric"
						class="history-card"
						:aria-label="selectedMetricTitle"
						:style="{ '--history-accent': selectedMetricColor }"
					>
						<header class="history-header">
							<div
								class="history-heading"
								:class="{ 'history-heading--network': selectedMetric === 'network' }"
							>
								<strong>{{ selectedMetricTitle }}</strong>
								<span v-if="selectedMetricValue" class="history-current">{{
									selectedMetricValue
								}}</span>
								<div v-if="selectedMetric === 'network'" class="network-legend">
									<span
										><i class="legend-download" aria-hidden="true"></i>↓
										{{ formatStatusRate(monitor.current.value.netRxRate, 'compact') }}</span
									>
									<span
										><i class="legend-upload" aria-hidden="true"></i>↑
										{{ formatStatusRate(monitor.current.value.netTxRate, 'compact') }}</span
									>
								</div>
								<button
									type="button"
									class="history-close"
									:aria-label="t('monitor.closeTrend')"
									@click="closeTrend"
								>
									<X :size="12" aria-hidden="true" />
								</button>
							</div>
							<div class="range-tabs" role="group" :aria-label="t('monitor.historyRange')">
								<button
									v-for="range in ranges"
									:key="range"
									type="button"
									:class="{ active: historyRange === range }"
									:aria-pressed="historyRange === range"
									:aria-label="t('monitor.minutes', { count: range })"
									@click="historyRange = range"
								>
									{{ t('monitor.minutesShort', { count: range }) }}
								</button>
							</div>
						</header>
						<StatusCharts
							:history="monitor.history.value"
							:sample-timestamp="monitor.current.value.timestamp"
							:metric="selectedMetric"
							:range-minutes="historyRange"
							:scale="localScale"
							:i18n="i18n"
						/>
					</section>
				</div>
			</section>
		</div>
	</section>
</template>

<style scoped src="./server-status.css"></style>
