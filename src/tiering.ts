import type { Api, Effort, Model } from "@oh-my-pi/pi-ai";
import { classifyModel } from "@oh-my-pi/pi-catalog/identity";
import { CatalogMetricsIndex } from "@oh-my-pi/pi-catalog/identity/metrics";
import { buildModelReferenceIndex, resolveModelReference } from "@oh-my-pi/pi-catalog/identity/reference";
import { buildConcreteModel } from "./config.ts";
import {
	configuredPools,
	type DiscoveredModelHint,
	type EffortSetting,
	type PoolProviderConfig,
	type PoolTier,
	type RankedModelCandidate,
	type TierPoolConfig,
	toPiEffort,
} from "./types.ts";

export interface AssignedPools {
	readonly high: readonly RankedModelCandidate[];
	readonly low: readonly RankedModelCandidate[];
	readonly translate: readonly RankedModelCandidate[];
	readonly unrankedIds: readonly string[];
}

export function assignModelPools(
	pool: PoolProviderConfig,
	discovered: readonly DiscoveredModelHint[],
	catalog: readonly Model<Api>[],
	env: Readonly<Record<string, string | undefined>> = process.env,
): AssignedPools {
	const references = buildModelReferenceIndex(catalog);
	const metrics = new CatalogMetricsIndex(catalog);
	const highInclude = new Set(pool.pools.high.include);
	const highExclude = new Set(pool.pools.high.exclude);
	const lowInclude = new Set(pool.pools.low.include);
	const lowExclude = new Set(pool.pools.low.exclude);
	const translateCfg = pool.pools.translate;
	const translateExclude = new Set(translateCfg?.exclude);

	const highList: Omit<RankedModelCandidate, "rankPosition">[] = [];
	const lowList: Omit<RankedModelCandidate, "rankPosition">[] = [];
	const translateList: Omit<RankedModelCandidate, "rankPosition">[] = [];
	const unrankedIds: string[] = [];

	const makeCandidate = (
		hint: DiscoveredModelHint,
		tier: PoolTier,
		tierCfg: TierPoolConfig,
		source: RankedModelCandidate["source"],
		score: number | null,
		model: Model<Api>,
	): Omit<RankedModelCandidate, "rankPosition"> => {
		const overrideEffort = tierCfg.effortOverrides[hint.id];
		const configuredEffort = overrideEffort ?? tierCfg.defaultEffort;
		return {
			modelId: hint.id,
			model,
			tier,
			source,
			score,
			configuredEffort,
			hasEffortOverride: overrideEffort !== undefined,
		};
	};

	const hintById = new Map<string, DiscoveredModelHint>();
	for (const hint of discovered) hintById.set(hint.id, hint);
	if (!pool.discovery) {
		for (const manualId of configuredPools(pool).flatMap(({ tierCfg }) => tierCfg.include)) {
			if (!hintById.has(manualId)) {
				hintById.set(manualId, { id: manualId });
			}
		}
	}

	for (const hint of hintById.values()) {
		const reference = resolveModelReference(hint.id, references);
		const model = buildConcreteModel(
			pool,
			{
				...hint,
				contextWindow: hint.contextWindow ?? reference?.contextWindow ?? undefined,
				reasoning: hint.reasoning ?? reference?.reasoning,
			},
			env,
		);
		const score = metrics.resolve({ ...model, identity: classifyModel(model.provider, model.id, { lenient: true }) })?.int;

		if (translateCfg && !translateExclude.has(hint.id)) {
			translateList.push(makeCandidate(hint, "translate", translateCfg, "all", null, model));
		}

		let placed = false;

		if (highInclude.has(hint.id) && !highExclude.has(hint.id)) {
			highList.push(makeCandidate(hint, "high", pool.pools.high, "manual", score ?? null, model));
			placed = true;
		}

		if (lowInclude.has(hint.id) && !lowExclude.has(hint.id)) {
			lowList.push(makeCandidate(hint, "low", pool.pools.low, "manual", score ?? null, model));
			placed = true;
		}

		if (placed) continue;

		if (score === undefined) {
			unrankedIds.push(hint.id);
			continue;
		}

		if (score >= pool.pools.high.minScore) {
			if (!highExclude.has(hint.id)) {
				highList.push(makeCandidate(hint, "high", pool.pools.high, "ranked", score, model));
			}
			continue;
		}

		if (score >= pool.pools.low.minScore) {
			if (!lowExclude.has(hint.id)) {
				lowList.push(makeCandidate(hint, "low", pool.pools.low, "ranked", score, model));
			}
		}
	}

	const sortAndNumber = (items: Omit<RankedModelCandidate, "rankPosition">[]): RankedModelCandidate[] => {
		const sorted = [...items].sort((a, b) => {
			if (a.score !== null && b.score !== null && a.score !== b.score) return b.score - a.score;
			if (a.score !== null && b.score === null) return -1;
			if (a.score === null && b.score !== null) return 1;
			return a.modelId.localeCompare(b.modelId);
		});
		return sorted.map((item, idx) => ({ ...item, rankPosition: idx + 1 }));
	};

	return {
		high: sortAndNumber(highList),
		low: sortAndNumber(lowList),
		translate: sortAndNumber(translateList),
		unrankedIds,
	};
}

export interface EffortResolutionInput {
	readonly configuredEffort?: EffortSetting;
	readonly hasEffortOverride: boolean;
	readonly callerReasoning?: Effort;
	readonly callerDisableReasoning?: boolean;
	readonly modelSupportsReasoning: boolean;
}

export interface ResolvedEffort {
	readonly reasoning: Effort | undefined;
	readonly disableReasoning: boolean;
}

function applyEffortSetting(effort: EffortSetting): ResolvedEffort {
	if (effort === "off") return { reasoning: undefined, disableReasoning: true };
	return { reasoning: toPiEffort(effort), disableReasoning: false };
}

export function resolveEffectiveEffort(input: EffortResolutionInput): ResolvedEffort {
	if (!input.modelSupportsReasoning) {
		return { reasoning: undefined, disableReasoning: false };
	}
	if (input.hasEffortOverride && input.configuredEffort !== undefined) {
		return applyEffortSetting(input.configuredEffort);
	}
	if (input.callerDisableReasoning) {
		return { reasoning: undefined, disableReasoning: true };
	}
	if (input.callerReasoning !== undefined) {
		return { reasoning: input.callerReasoning, disableReasoning: false };
	}
	if (input.configuredEffort !== undefined) {
		return applyEffortSetting(input.configuredEffort);
	}
	return { reasoning: undefined, disableReasoning: false };
}
