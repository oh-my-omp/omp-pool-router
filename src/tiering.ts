import type { Effort } from "@oh-my-pi/pi-ai";
import { buildConcreteModel } from "./config.ts";
import { matchModelRank } from "./ranking.ts";
import {
	type DiscoveredModelHint,
	type EffortSetting,
	type PoolProviderConfig,
	type PoolTier,
	type RankEntry,
	type RankedModelCandidate,
	toPiEffort,
} from "./types.ts";

export interface AssignedPools {
	readonly high: readonly RankedModelCandidate[];
	readonly low: readonly RankedModelCandidate[];
	readonly unrankedIds: readonly string[];
}

export function assignModelPools(
	pool: PoolProviderConfig,
	discovered: readonly DiscoveredModelHint[],
	ranks: readonly RankEntry[],
	env: Readonly<Record<string, string | undefined>> = process.env,
): AssignedPools {
	const highInclude = new Set(pool.pools.high.include);
	const highExclude = new Set(pool.pools.high.exclude);
	const lowInclude = new Set(pool.pools.low.include);
	const lowExclude = new Set(pool.pools.low.exclude);

	const highList: Omit<RankedModelCandidate, "rankPosition">[] = [];
	const lowList: Omit<RankedModelCandidate, "rankPosition">[] = [];
	const unrankedIds: string[] = [];

	const makeCandidate = (
		hint: DiscoveredModelHint,
		tier: PoolTier,
		source: "ranked" | "manual",
		score: number | null,
		matchedSlug: string | undefined,
		rankContextWindow: number | undefined,
		rankReasoning: boolean | undefined,
	): Omit<RankedModelCandidate, "rankPosition"> => {
		const tierCfg = pool.pools[tier];
		const overrideEffort = tierCfg.effortOverrides[hint.id];
		const configuredEffort = overrideEffort ?? tierCfg.defaultEffort;
		const enrichedHint: DiscoveredModelHint = {
			...hint,
			contextWindow: hint.contextWindow ?? rankContextWindow,
			reasoning: hint.reasoning ?? rankReasoning,
		};
		return {
			modelId: hint.id,
			model: buildConcreteModel(pool, enrichedHint, env),
			tier,
			source,
			score,
			matchedSlug,
			configuredEffort,
			hasEffortOverride: overrideEffort !== undefined,
		};
	};

	const hintById = new Map<string, DiscoveredModelHint>();
	for (const hint of discovered) hintById.set(hint.id, hint);
	if (!pool.discovery) {
		for (const manualId of [...pool.pools.high.include, ...pool.pools.low.include]) {
			if (!hintById.has(manualId)) {
				hintById.set(manualId, { id: manualId });
			}
		}
	}

	for (const hint of hintById.values()) {
		const matched = matchModelRank(hint.id, ranks, {
			metric: pool.ranking.metric,
			preferredEffort: pool.pools.high.defaultEffort,
			aliases: pool.ranking.aliases,
		});

		let placed = false;

		if (highInclude.has(hint.id) && !highExclude.has(hint.id)) {
			highList.push(
				makeCandidate(
					hint,
					"high",
					"manual",
					matched?.score ?? null,
					matched?.slug,
					matched?.entry.contextWindowTokens,
					matched?.entry.isReasoning,
				),
			);
			placed = true;
		}

		if (lowInclude.has(hint.id) && !lowExclude.has(hint.id)) {
			lowList.push(
				makeCandidate(
					hint,
					"low",
					"manual",
					matched?.score ?? null,
					matched?.slug,
					matched?.entry.contextWindowTokens,
					matched?.entry.isReasoning,
				),
			);
			placed = true;
		}

		if (placed) continue;

		if (!matched) {
			unrankedIds.push(hint.id);
			continue;
		}

		if (matched.score >= pool.pools.high.minScore) {
			if (!highExclude.has(hint.id)) {
				highList.push(
					makeCandidate(hint, "high", "ranked", matched.score, matched.slug, matched.entry.contextWindowTokens, matched.entry.isReasoning),
				);
			}
			continue;
		}

		if (matched.score >= pool.pools.low.minScore) {
			if (!lowExclude.has(hint.id)) {
				lowList.push(
					makeCandidate(hint, "low", "ranked", matched.score, matched.slug, matched.entry.contextWindowTokens, matched.entry.isReasoning),
				);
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
