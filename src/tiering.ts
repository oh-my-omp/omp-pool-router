import type { Api, Effort, Model } from "@oh-my-pi/pi-ai";
import { classifyModel } from "@oh-my-pi/pi-catalog/identity";
import { CatalogMetricsIndex } from "@oh-my-pi/pi-catalog/identity/metrics";
import { buildModelReferenceIndex, resolveModelReference } from "@oh-my-pi/pi-catalog/identity/reference";
import { buildConcreteModel } from "./config.ts";
import {
	type DiscoveredModelHint,
	type EffortSetting,
	type PoolConfig,
	type PoolProviderConfig,
	type RankedModelCandidate,
	toPiEffort,
} from "./types.ts";

export interface AssignedPools {
	readonly pools: ReadonlyMap<string, readonly RankedModelCandidate[]>;
	readonly unrankedIds: readonly string[];
}

type UnrankedCandidate = Omit<RankedModelCandidate, "rankPosition">;

function sortAndNumber(items: readonly UnrankedCandidate[]): RankedModelCandidate[] {
	const sorted = [...items].sort((a, b) => {
		if (a.score !== null && b.score !== null && a.score !== b.score) return b.score - a.score;
		if (a.score !== null && b.score === null) return -1;
		if (a.score === null && b.score !== null) return 1;
		return a.modelId.localeCompare(b.modelId);
	});
	return sorted.map((item, idx) => ({ ...item, rankPosition: idx + 1 }));
}

export function assignModelPools(
	pool: PoolProviderConfig,
	discovered: readonly DiscoveredModelHint[],
	catalog: readonly Model<Api>[],
	env: Readonly<Record<string, string | undefined>> = process.env,
): AssignedPools {
	const references = buildModelReferenceIndex(catalog);
	const metrics = new CatalogMetricsIndex(catalog);
	const configs = Object.values(pool.pools);
	const openPools = configs.filter((cfg) => cfg.members.kind === "all");
	const scoredPools = configs
		.flatMap((cfg) => (cfg.members.kind === "scored" ? [{ cfg, minScore: cfg.members.minScore }] : []))
		.sort((a, b) => b.minScore - a.minScore);
	const highFloor = pool.pools.high.members.kind === "scored" ? pool.pools.high.members.minScore : Number.POSITIVE_INFINITY;
	const tiers = scoredPools.filter(({ cfg, minScore }) => cfg.key !== "low" || minScore < highFloor);

	const lists = new Map<string, UnrankedCandidate[]>(configs.map((cfg) => [cfg.key, []]));
	const unrankedIds: string[] = [];

	const hintById = new Map<string, DiscoveredModelHint>();
	for (const hint of discovered) hintById.set(hint.id, hint);
	if (!pool.discovery) {
		for (const manualId of configs.flatMap((cfg) => cfg.include)) {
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

		const place = (cfg: PoolConfig, source: RankedModelCandidate["source"], shownScore: number | null): void => {
			if (cfg.exclude.includes(hint.id)) return;
			const overrideEffort = cfg.effortOverrides[hint.id];
			lists.get(cfg.key)?.push({
				modelId: hint.id,
				model,
				poolKey: cfg.key,
				source,
				score: shownScore,
				configuredEffort: overrideEffort ?? cfg.defaultEffort,
				hasEffortOverride: overrideEffort !== undefined,
			});
		};

		for (const cfg of openPools) place(cfg, "all", null);

		const manual = scoredPools.filter(({ cfg }) => cfg.include.includes(hint.id) && !cfg.exclude.includes(hint.id));
		if (manual.length > 0) {
			for (const { cfg } of manual) place(cfg, "manual", score ?? null);
			continue;
		}

		if (score === undefined) {
			unrankedIds.push(hint.id);
			continue;
		}

		const target = tiers.find(({ minScore }) => score >= minScore);
		if (target) place(target.cfg, "ranked", score);
	}

	return {
		pools: new Map([...lists].map(([key, items]) => [key, sortAndNumber(items)])),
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
