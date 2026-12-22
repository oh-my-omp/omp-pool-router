import type { Api, Effort, Model } from "@oh-my-pi/pi-ai";

export const POOL_TIERS = ["high", "low", "translate"] as const;

export type PoolTier = (typeof POOL_TIERS)[number];

export type ProbeKind = "tool-call" | "text";

export const PROBE_KIND_BY_TIER: Readonly<Record<PoolTier, ProbeKind>> = {
	high: "tool-call",
	low: "tool-call",
	translate: "text",
};

export type EffortName = `${Effort}`;

export type EffortSetting = EffortName | "off";

export function toPiEffort(name: EffortName): Effort {
	return name as Effort;
}

export type ProviderOrigin = "provider-inline" | "top-level";

export type DiscoveryType =
	| "ollama"
	| "llama.cpp"
	| "lm-studio"
	| "openai-models-list"
	| "proxy"
	| "litellm"
	| "openrouter"
	| "apple-foundation-models";

export interface DiscoveryConfig {
	readonly type: DiscoveryType;
	readonly timeoutMs?: number;
	readonly injectV1?: boolean;
	readonly advertisedReasoning?: boolean;
}

export interface ModelOverrideConfig {
	readonly name?: string;
	readonly api?: Api;
	readonly baseUrl?: string;
	readonly reasoning?: boolean;
	readonly thinking?: Model<Api>["thinking"];
	readonly input?: readonly ("text" | "image")[];
	readonly supportsTools?: boolean;
	readonly contextWindow?: number;
	readonly maxContextWindow?: number;
	readonly maxTokens?: number;
	readonly omitMaxOutputTokens?: boolean;
	readonly preferWebsockets?: boolean;
	readonly headers?: Readonly<Record<string, string>>;
	readonly compat?: Readonly<Record<string, unknown>>;
}

export interface StaticModelConfig extends ModelOverrideConfig {
	readonly id: string;
}

export interface ModelRuleConfig extends ModelOverrideConfig {
	readonly match: string;
}

export interface FastTrackConfig {
	readonly minScore?: number;
	readonly topN?: number;
	readonly maxLatencyMs: number;
}

export interface TierPoolConfig {
	readonly id: string;
	readonly name: string;
	readonly minScore: number;
	readonly defaultEffort?: EffortSetting;
	readonly include: readonly string[];
	readonly exclude: readonly string[];
	readonly effortOverrides: Readonly<Record<string, EffortSetting>>;
	readonly fastTrack: FastTrackConfig;
	readonly contextWindow: number;
	readonly maxTokens: number;
}

export type ModelCatalogSource = () => readonly Model<Api>[];

export interface ProbeConfig {
	readonly timeoutMs: number;
}

export interface BlacklistConfig {
	readonly consecutiveFailures: number;
	readonly errorRateThreshold: number;
	readonly minSamples: number;
	readonly windowSize: number;
	readonly cooldownHours: readonly number[];
	readonly permanent: boolean;
}

export interface PoolProviderConfig {
	readonly sourceProviderName: string;
	readonly virtualProviderName: string;
	readonly origin: ProviderOrigin;
	readonly baseUrl: string;
	readonly api: Api;
	readonly apiKey?: string;
	readonly auth: "apiKey" | "none" | "oauth";
	readonly authHeader?: boolean;
	readonly headers?: Readonly<Record<string, string>>;
	readonly compat?: Readonly<Record<string, unknown>>;
	readonly discovery?: DiscoveryConfig;
	readonly models: readonly StaticModelConfig[];
	readonly modelOverrides: Readonly<Record<string, ModelOverrideConfig>>;
	readonly modelRules: readonly ModelRuleConfig[];
	readonly pools: {
		readonly high: TierPoolConfig;
		readonly low: TierPoolConfig;
		readonly translate?: TierPoolConfig;
	};
	readonly probe: ProbeConfig;
	readonly blacklist: BlacklistConfig;
}

export interface ParsedPoolRouterConfig {
	readonly pools: readonly PoolProviderConfig[];
	readonly warnings: readonly string[];
}

export interface DiscoveredModelHint {
	readonly id: string;
	readonly name?: string;
	readonly api?: Api;
	readonly reasoning?: boolean;
	readonly input?: readonly ("text" | "image")[];
	readonly contextWindow?: number;
	readonly maxTokens?: number;
	readonly supportsTools?: boolean;
}

export interface RankedModelCandidate {
	readonly modelId: string;
	readonly model: Model<Api>;
	readonly tier: PoolTier;
	readonly source: "ranked" | "manual" | "all";
	readonly score: number | null;
	readonly configuredEffort?: EffortSetting;
	readonly hasEffortOverride: boolean;
	readonly rankPosition: number;
}

export type ProbeOutcome =
	| { readonly status: "pass"; readonly latencyMs: number; readonly checkedAt: number }
	| { readonly status: "timeout"; readonly latencyMs: number; readonly checkedAt: number }
	| { readonly status: "error"; readonly latencyMs: number; readonly error: string; readonly checkedAt: number }
	| { readonly status: "no-tool-call"; readonly latencyMs: number; readonly checkedAt: number }
	| { readonly status: "no-text"; readonly latencyMs: number; readonly checkedAt: number };

export interface ModelMetricsSnapshot {
	readonly provider: string;
	readonly modelId: string;
	readonly totalRequests: number;
	readonly totalErrors: number;
	readonly recentSamples: number;
	readonly recentErrors: number;
	readonly errorRate: number;
	readonly consecutiveFailures: number;
	readonly avgTtftMs: number | null;
	readonly avgDurationMs: number | null;
	readonly lastProbeLatencyMs: number | null;
	readonly lastProbeStatus: ProbeOutcome["status"] | null;
	readonly lastSuccessAt: number | null;
	readonly lastErrorAt: number | null;
	readonly lastErrorMessage: string | null;
}

export interface BlacklistEntry {
	readonly provider: string;
	readonly modelId: string;
	readonly reason: string;
	readonly strikeCount: number;
	readonly blacklistedAt: number;
	readonly expiresAt: number | null;
	readonly manual: boolean;
}

export type BlacklistState =
	| { readonly kind: "active" }
	| { readonly kind: "blocked"; readonly entry: BlacklistEntry }
	| { readonly kind: "half-open"; readonly entry: BlacklistEntry };

export function configuredPools(config: PoolProviderConfig): readonly { readonly tier: PoolTier; readonly tierCfg: TierPoolConfig }[] {
	return POOL_TIERS.flatMap((tier) => {
		const tierCfg = config.pools[tier];
		return tierCfg ? [{ tier, tierCfg }] : [];
	});
}
