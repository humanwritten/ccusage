import type {
	HourlyReportRow,
	HourlyUsageSummary,
	ModelPricing,
	ModelUsage,
	PricingSource,
	TokenUsageEvent,
} from './_types.ts';
import { toDateKey, toHourKey } from './date-utils.ts';
import { addUsage, calculateCostUSD, createEmptyUsage } from './token-utils.ts';

export type HourlyReportOptions = {
	timezone?: string;
	locale?: string;
	pricingSource: PricingSource;
	todayOnly?: boolean;
	now?: Date;
};

type HourlyRange = {
	startMs: number;
	endMs: number;
	todayDateKey: string;
};

export function getLast24HoursRange(timezone?: string, now: Date = new Date()): HourlyRange {
	const endMs = now.getTime();
	const startMs = endMs - 24 * 60 * 60 * 1000;
	const todayDateKey = toDateKey(now.toISOString(), timezone);
	return { startMs, endMs, todayDateKey };
}

function createSummary(hour: string, initialTimestamp: string): HourlyUsageSummary {
	return {
		hour,
		firstTimestamp: initialTimestamp,
		inputTokens: 0,
		cachedInputTokens: 0,
		outputTokens: 0,
		reasoningOutputTokens: 0,
		totalTokens: 0,
		costUSD: 0,
		models: new Map(),
	};
}

export async function buildHourlyReport(
	events: TokenUsageEvent[],
	options: HourlyReportOptions,
): Promise<HourlyReportRow[]> {
	const timezone = options.timezone;
	const pricingSource = options.pricingSource;
	const now = options.now ?? new Date();

	const range = getLast24HoursRange(timezone, now);

	const summaries = new Map<string, HourlyUsageSummary>();

	for (const event of events) {
		const rawModelName = event.model;
		if (rawModelName == null) {
			continue;
		}
		const modelName = rawModelName.trim();
		if (modelName === '') {
			continue;
		}

		const ts = new Date(event.timestamp).getTime();
		if (Number.isNaN(ts) || ts < range.startMs || ts > range.endMs) {
			continue;
		}

		const hourKey = toHourKey(event.timestamp, timezone);
		if (options.todayOnly === true && !hourKey.startsWith(range.todayDateKey)) {
			continue;
		}

		const summary = summaries.get(hourKey) ?? createSummary(hourKey, event.timestamp);
		if (!summaries.has(hourKey)) {
			summaries.set(hourKey, summary);
		}

		addUsage(summary, event);
		const modelUsage: ModelUsage = summary.models.get(modelName) ?? {
			...createEmptyUsage(),
			isFallback: false,
		};
		if (!summary.models.has(modelName)) {
			summary.models.set(modelName, modelUsage);
		}
		addUsage(modelUsage, event);
		if (event.isFallbackModel === true) {
			modelUsage.isFallback = true;
		}
	}

	if (summaries.size === 0) {
		return [];
	}

	const uniqueModels = new Set<string>();
	for (const summary of summaries.values()) {
		for (const modelName of summary.models.keys()) {
			uniqueModels.add(modelName);
		}
	}

	const modelPricing = new Map<string, Awaited<ReturnType<PricingSource['getPricing']>>>();
	for (const modelName of uniqueModels) {
		modelPricing.set(modelName, await pricingSource.getPricing(modelName));
	}

	const sortedSummaries = Array.from(summaries.values()).sort((a, b) =>
		a.hour.localeCompare(b.hour),
	);

	const rows: HourlyReportRow[] = [];
	for (const summary of sortedSummaries) {
		let cost = 0;
		for (const [modelName, usage] of summary.models) {
			const pricing = modelPricing.get(modelName);
			if (pricing == null) {
				continue;
			}
			cost += calculateCostUSD(usage, pricing);
		}
		summary.costUSD = cost;

		const rowModels: Record<string, ModelUsage> = {};
		for (const [modelName, usage] of summary.models) {
			rowModels[modelName] = { ...usage };
		}

		rows.push({
			hour: summary.hour,
			inputTokens: summary.inputTokens,
			cachedInputTokens: summary.cachedInputTokens,
			outputTokens: summary.outputTokens,
			reasoningOutputTokens: summary.reasoningOutputTokens,
			totalTokens: summary.totalTokens,
			costUSD: cost,
			models: rowModels,
		});
	}

	return rows;
}

if (import.meta.vitest != null) {
	describe('buildHourlyReport', () => {
		it('groups events by hour within the last 24 hours and computes costs', async () => {
			const pricing = new Map([
				[
					'gpt-5',
					{ inputCostPerMToken: 1.25, cachedInputCostPerMToken: 0.125, outputCostPerMToken: 10 },
				],
			]);
			const stubPricingSource: PricingSource = {
				async getPricing(model: string): Promise<ModelPricing> {
					const value = pricing.get(model);
					if (value == null) {
						throw new Error(`Missing pricing for ${model}`);
					}
					return value;
				},
			};

			const now = new Date('2025-09-12T12:30:00.000Z');
			const report = await buildHourlyReport(
				[
					{
						sessionId: 'session-1',
						timestamp: '2025-09-12T11:05:00.000Z',
						model: 'gpt-5',
						inputTokens: 1_000,
						cachedInputTokens: 200,
						outputTokens: 500,
						reasoningOutputTokens: 0,
						totalTokens: 1_500,
					},
					{
						sessionId: 'session-1',
						timestamp: '2025-09-12T11:55:00.000Z',
						model: 'gpt-5',
						inputTokens: 400,
						cachedInputTokens: 100,
						outputTokens: 200,
						reasoningOutputTokens: 50,
						totalTokens: 750,
					},
					{
						sessionId: 'session-1',
						timestamp: '2025-09-11T10:00:00.000Z',
						model: 'gpt-5',
						inputTokens: 999,
						cachedInputTokens: 0,
						outputTokens: 999,
						reasoningOutputTokens: 0,
						totalTokens: 1_998,
					},
				],
				{ pricingSource: stubPricingSource, now },
			);

			expect(report).toHaveLength(1);
			expect(report[0]!.hour).toBe('2025-09-12 11:00');
			expect(report[0]!.inputTokens).toBe(1_400);
			expect(report[0]!.cachedInputTokens).toBe(300);
			expect(report[0]!.outputTokens).toBe(700);
			expect(report[0]!.reasoningOutputTokens).toBe(50);

			const expectedCost =
				(1_100 / 1_000_000) * 1.25 +
				(300 / 1_000_000) * 0.125 +
				(700 / 1_000_000) * 10;
			expect(report[0]!.costUSD).toBeCloseTo(expectedCost, 10);
		});

		it('filters to today when todayOnly is true', async () => {
			const stubPricingSource: PricingSource = {
				async getPricing(): Promise<ModelPricing> {
					return { inputCostPerMToken: 0, cachedInputCostPerMToken: 0, outputCostPerMToken: 0 };
				},
			};

			const now = new Date('2025-09-12T01:10:00.000Z');
			const report = await buildHourlyReport(
				[
					{
						sessionId: 'session-1',
						timestamp: '2025-09-11T23:55:00.000Z',
						model: 'gpt-5',
						inputTokens: 1,
						cachedInputTokens: 0,
						outputTokens: 0,
						reasoningOutputTokens: 0,
						totalTokens: 1,
					},
					{
						sessionId: 'session-1',
						timestamp: '2025-09-12T00:05:00.000Z',
						model: 'gpt-5',
						inputTokens: 2,
						cachedInputTokens: 0,
						outputTokens: 0,
						reasoningOutputTokens: 0,
						totalTokens: 2,
					},
				],
				{ pricingSource: stubPricingSource, now, todayOnly: true, timezone: 'UTC' },
			);

			expect(report).toHaveLength(1);
			expect(report[0]!.hour).toBe('2025-09-12 00:00');
			expect(report[0]!.inputTokens).toBe(2);
		});
	});
}

