import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, Effort, Model } from "@oh-my-pi/pi-ai";
import { YAML } from "bun";
import {
	type BlacklistConfig,
	type DiscoveredModelHint,
	type DiscoveryConfig,
	type DiscoveryType,
	type EffortSetting,
	type FastTrackConfig,
	type ModelOverrideConfig,
	type ModelRuleConfig,
	type ParsedPoolRouterConfig,
	type PoolConfig,
	type PoolMembers,
	type PoolProviderConfig,
	type ProbeKind,
	type ProviderOrigin,
	type StaticModelConfig,
	toPiEffort,
} from "./types.ts";

const EFFORT_BY_NAME: Readonly<Record<string, EffortSetting>> = {
	off: "off",
	minimal: "minimal",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};
type ThinkingConfig = NonNullable<Model<Api>["thinking"]>;
type ThinkingMode = ThinkingConfig["mode"];
const THINKING_MODES: { readonly [Mode in ThinkingMode]: Mode } = {
	effort: "effort",
	budget: "budget",
	"google-level": "google-level",
	"anthropic-adaptive": "anthropic-adaptive",
	"anthropic-budget-effort": "anthropic-budget-effort",
};
const VALID_DISCOVERY_TYPES: ReadonlySet<string> = new Set([
	"ollama",
	"llama.cpp",
	"lm-studio",
	"openai-models-list",
	"proxy",
	"litellm",
	"openrouter",
	"apple-foundation-models",
]);

const DEFAULT_HIGH_MIN_SCORE = 30;
const DEFAULT_LOW_MIN_SCORE = 15;
const DEFAULT_PROBE_TIMEOUT_MS = 3000;
const DEFAULT_HIGH_FAST_TRACK_MS = 1200;
const DEFAULT_LOW_FAST_TRACK_MS = 1000;
const DEFAULT_COOLDOWN_HOURS: readonly number[] = [6, 24, 72];
const DEFAULT_CONTEXT_WINDOW = 128000;
const DEFAULT_MAX_TOKENS = 16384;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asPositiveNumber(value: unknown): number | undefined {
	const num = asNumber(value);
	return num !== undefined && num > 0 ? num : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

function asStringArray(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
}

function asStringRecord(value: unknown): Record<string, string> | undefined {
	if (!isRecord(value)) return undefined;
	const result: Record<string, string> = {};
	for (const [key, entry] of Object.entries(value)) {
		if (typeof entry === "string") result[key] = entry;
	}
	return Object.keys(result).length > 0 ? result : undefined;
}

function asEffort(value: unknown): EffortSetting | undefined {
	if (typeof value !== "string") return undefined;
	return EFFORT_BY_NAME[value.trim().toLowerCase()];
}

function parseEffortMap(value: unknown): Record<string, EffortSetting> {
	if (!isRecord(value)) return {};
	const result: Record<string, EffortSetting> = {};
	for (const [modelId, rawEffort] of Object.entries(value)) {
		const effort = asEffort(rawEffort);
		if (effort !== undefined) result[modelId] = effort;
	}
	return result;
}

function parseInputModalities(value: unknown): readonly ("text" | "image")[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const filtered = value.filter((item): item is "text" | "image" => item === "text" || item === "image");
	return filtered.length > 0 ? filtered : undefined;
}

function asThinkingMode(value: unknown): ThinkingMode | undefined {
	const name = asString(value);
	return Object.values(THINKING_MODES).find((mode) => mode === name);
}

function asPiEffort(value: unknown): Effort | undefined {
	const effort = asEffort(value);
	return effort === undefined || effort === "off" ? undefined : toPiEffort(effort);
}

function parseEffortWireMap(value: unknown): Partial<Record<Effort, string>> | undefined {
	if (!isRecord(value)) return undefined;
	const map: Partial<Record<Effort, string>> = {};
	for (const [name, wire] of Object.entries(value)) {
		const effort = asPiEffort(name);
		if (effort !== undefined && typeof wire === "string") map[effort] = wire;
	}
	return Object.keys(map).length > 0 ? map : undefined;
}

function parseThinkingConfig(raw: unknown): ThinkingConfig | undefined {
	if (!isRecord(raw)) return undefined;
	const mode = asThinkingMode(raw.mode);
	const efforts = (Array.isArray(raw.efforts) ? raw.efforts : []).map(asPiEffort).filter((effort) => effort !== undefined);
	if (mode === undefined || efforts.length === 0) return undefined;
	return {
		mode,
		efforts,
		defaultLevel: asPiEffort(raw.defaultLevel),
		effortMap: parseEffortWireMap(raw.effortMap),
		supportsDisplay: asBoolean(raw.supportsDisplay),
		requiresEffort: asBoolean(raw.requiresEffort),
	};
}

function parseModelOverride(raw: unknown): ModelOverrideConfig {
	if (!isRecord(raw)) return {};
	return {
		name: asString(raw.name),
		api: asString(raw.api) as Api | undefined,
		baseUrl: asString(raw.baseUrl),
		reasoning: asBoolean(raw.reasoning),
		thinking: parseThinkingConfig(raw.thinking),
		input: parseInputModalities(raw.input),
		supportsTools: asBoolean(raw.supportsTools),
		contextWindow: asPositiveNumber(raw.contextWindow),
		maxContextWindow: asPositiveNumber(raw.maxContextWindow),
		maxTokens: asPositiveNumber(raw.maxTokens),
		omitMaxOutputTokens: asBoolean(raw.omitMaxOutputTokens),
		preferWebsockets: asBoolean(raw.preferWebsockets),
		headers: asStringRecord(raw.headers),
		compat: isRecord(raw.compat) ? { ...raw.compat } : undefined,
	};
}

function parseDiscovery(raw: unknown): DiscoveryConfig | undefined {
	if (!isRecord(raw)) return undefined;
	const type = asString(raw.type);
	if (!type || !VALID_DISCOVERY_TYPES.has(type)) return undefined;
	return {
		type: type as DiscoveryType,
		timeoutMs: asPositiveNumber(raw.timeoutMs),
		injectV1: asBoolean(raw.injectV1),
		advertisedReasoning: asBoolean(raw.advertisedReasoning),
	};
}

function parseStaticModels(raw: unknown): StaticModelConfig[] {
	if (!Array.isArray(raw)) return [];
	const models: StaticModelConfig[] = [];
	for (const item of raw) {
		if (!isRecord(item)) continue;
		const id = asString(item.id);
		if (!id) continue;
		models.push({ id, ...parseModelOverride(item) });
	}
	return models;
}

function parseModelOverrides(raw: unknown): Record<string, ModelOverrideConfig> {
	if (!isRecord(raw)) return {};
	const result: Record<string, ModelOverrideConfig> = {};
	for (const [modelId, override] of Object.entries(raw)) {
		if (!isRecord(override)) continue;
		result[modelId] = parseModelOverride(override);
	}
	return result;
}

function parseModelRules(raw: unknown, warnings: string[], owner: string): ModelRuleConfig[] {
	if (!Array.isArray(raw)) return [];
	const rules: ModelRuleConfig[] = [];
	for (const item of raw) {
		if (!isRecord(item)) continue;
		const match = asString(item.match);
		if (!match) continue;
		try {
			new RegExp(match);
			rules.push({ match, ...parseModelOverride(item) });
		} catch {
			warnings.push(`${owner}: invalid regex in modelRules "${match}"`);
		}
	}
	return rules;
}

function parseFastTrack(raw: unknown, defaultMaxLatencyMs: number): FastTrackConfig {
	if (!isRecord(raw)) {
		return { minScore: undefined, topN: 3, maxLatencyMs: defaultMaxLatencyMs };
	}
	const minScore = asNumber(raw.minScore);
	const topN = asPositiveNumber(raw.topN);
	return {
		minScore,
		topN: minScore === undefined && topN === undefined ? 3 : topN,
		maxLatencyMs: asPositiveNumber(raw.maxLatencyMs) ?? defaultMaxLatencyMs,
	};
}

function parseMembers(rec: Record<string, unknown>, defaultMinScore: number, warnings: string[], owner: string): PoolMembers {
	const kind = rec.members ?? "scored";
	if (kind === "all") return { kind };
	if (kind !== "scored") warnings.push(`poolRouter(${owner}): unknown members "${String(kind)}"; using "scored"`);
	return { kind: "scored", minScore: asNumber(rec.minScore) ?? defaultMinScore };
}

function parseProbeKind(value: unknown, warnings: string[], owner: string): ProbeKind {
	if (value === "text") return value;
	if (value !== undefined && value !== "tool-call") {
		warnings.push(`poolRouter(${owner}): unknown probe "${String(value)}"; using "tool-call"`);
	}
	return "tool-call";
}

function parsePool(key: string, raw: unknown, virtualProviderName: string, warnings: string[]): PoolConfig {
	const rec = isRecord(raw) ? raw : {};
	const id = asString(rec.id) ?? key;
	const owner = `${virtualProviderName}/${id}`;
	const defaultMinScore = key === "high" ? DEFAULT_HIGH_MIN_SCORE : key === "low" ? DEFAULT_LOW_MIN_SCORE : 0;
	const defaultFastTrackMs = key === "high" ? DEFAULT_HIGH_FAST_TRACK_MS : DEFAULT_LOW_FAST_TRACK_MS;
	return {
		key,
		id,
		name: asString(rec.name) ?? `${virtualProviderName} (${id})`,
		members: parseMembers(rec, defaultMinScore, warnings, owner),
		probe: parseProbeKind(rec.probe, warnings, owner),
		defaultEffort: asEffort(rec.defaultEffort),
		include: asStringArray(rec.include),
		exclude: asStringArray(rec.exclude),
		effortOverrides: parseEffortMap(rec.effortOverrides),
		fastTrack: parseFastTrack(rec.fastTrack, defaultFastTrackMs),
		contextWindow: asPositiveNumber(rec.contextWindow) ?? DEFAULT_CONTEXT_WINDOW,
		maxTokens: asPositiveNumber(rec.maxTokens) ?? DEFAULT_MAX_TOKENS,
	};
}

function parsePools(rawPools: Record<string, unknown>, virtualProviderName: string, warnings: string[]): PoolProviderConfig["pools"] {
	const pools: Record<"high" | "low", PoolConfig> & Record<string, PoolConfig> = {
		high: parsePool("high", rawPools.high, virtualProviderName, warnings),
		low: parsePool("low", rawPools.low, virtualProviderName, warnings),
	};
	for (const [key, raw] of Object.entries(rawPools)) {
		if (key === "high" || key === "low") continue;
		const pool = parsePool(key, raw, virtualProviderName, warnings);
		if (Object.values(pools).some((other) => other.id === pool.id)) {
			warnings.push(`poolRouter(${virtualProviderName}): duplicate pool id "${pool.id}" ignored`);
			continue;
		}
		pools[key] = pool;
	}
	return pools;
}

function parseBlacklist(raw: unknown): BlacklistConfig {
	const rec = isRecord(raw) ? raw : {};
	const rawCooldown = Array.isArray(rec.cooldownHours)
		? rec.cooldownHours.filter((item): item is number => typeof item === "number" && Number.isFinite(item) && item > 0)
		: [];
	const errorRate = asNumber(rec.errorRateThreshold);
	return {
		consecutiveFailures: Math.max(1, Math.floor(asPositiveNumber(rec.consecutiveFailures) ?? 3)),
		errorRateThreshold: errorRate !== undefined && errorRate > 0 && errorRate <= 1 ? errorRate : 0.8,
		minSamples: Math.max(1, Math.floor(asPositiveNumber(rec.minSamples) ?? 5)),
		windowSize: Math.max(5, Math.floor(asPositiveNumber(rec.windowSize) ?? 20)),
		cooldownHours: rawCooldown.length > 0 ? rawCooldown : DEFAULT_COOLDOWN_HOURS,
		permanent: asBoolean(rec.permanent) ?? false,
	};
}

function parseSinglePoolProvider(
	sourceProviderName: string,
	providerRecord: Record<string, unknown>,
	routerRecord: Record<string, unknown>,
	origin: ProviderOrigin,
	warnings: string[],
): PoolProviderConfig | undefined {
	if (asBoolean(routerRecord.enabled) === false) return undefined;
	const baseUrl = asString(providerRecord.baseUrl);
	if (!baseUrl) {
		warnings.push(`poolRouter(${sourceProviderName}): missing baseUrl`);
		return undefined;
	}
	const defaultVirtualName = origin === "provider-inline" ? `${sourceProviderName}-auto` : sourceProviderName;
	const virtualProviderName = asString(routerRecord.provider) ?? defaultVirtualName;
	if (origin === "provider-inline" && virtualProviderName === sourceProviderName) {
		warnings.push(
			`poolRouter(${sourceProviderName}): virtual provider name matches native provider name; using "${sourceProviderName}-auto" to avoid clobbering direct models.yml provider`,
		);
	}
	const effectiveVirtualName =
		origin === "provider-inline" && virtualProviderName === sourceProviderName ? `${sourceProviderName}-auto` : virtualProviderName;
	const rawPools = isRecord(routerRecord.pools) ? routerRecord.pools : {};
	const rawProbe = isRecord(routerRecord.probe) ? routerRecord.probe : {};
	const rawAuth = asString(providerRecord.auth);
	const auth: "apiKey" | "none" | "oauth" = rawAuth === "none" || rawAuth === "oauth" ? rawAuth : "apiKey";

	return {
		sourceProviderName,
		virtualProviderName: effectiveVirtualName,
		origin,
		baseUrl,
		api: (asString(providerRecord.api) as Api | undefined) ?? "openai-completions",
		apiKey: asString(providerRecord.apiKey),
		auth,
		authHeader: asBoolean(providerRecord.authHeader),
		headers: asStringRecord(providerRecord.headers),
		compat: isRecord(providerRecord.compat) ? { ...providerRecord.compat } : undefined,
		discovery: parseDiscovery(providerRecord.discovery),
		models: parseStaticModels(providerRecord.models),
		modelOverrides: parseModelOverrides(providerRecord.modelOverrides),
		modelRules: parseModelRules(routerRecord.modelRules, warnings, sourceProviderName),
		pools: parsePools(rawPools, effectiveVirtualName, warnings),
		probe: {
			timeoutMs: asPositiveNumber(rawProbe.timeoutMs) ?? DEFAULT_PROBE_TIMEOUT_MS,
		},
		blacklist: parseBlacklist(routerRecord.blacklist),
	};
}

export function parseModelsYamlForPoolRouter(yamlContent: string): ParsedPoolRouterConfig {
	const warnings: string[] = [];
	const pools: PoolProviderConfig[] = [];
	if (yamlContent.trim().length === 0) return { pools, warnings };

	let parsed: unknown;
	try {
		parsed = YAML.parse(yamlContent);
	} catch (error) {
		warnings.push(`Failed to parse models.yml: ${error instanceof Error ? error.message : String(error)}`);
		return { pools, warnings };
	}
	if (!isRecord(parsed)) return { pools, warnings };

	const seenVirtualNames = new Set<string>();
	const register = (pool: PoolProviderConfig | undefined): void => {
		if (!pool) return;
		if (seenVirtualNames.has(pool.virtualProviderName)) {
			warnings.push(`Duplicate virtual provider name "${pool.virtualProviderName}" ignored`);
			return;
		}
		seenVirtualNames.add(pool.virtualProviderName);
		pools.push(pool);
	};

	if (isRecord(parsed.providers)) {
		for (const [providerName, entry] of Object.entries(parsed.providers)) {
			if (!isRecord(entry) || !isRecord(entry.poolRouter)) continue;
			register(parseSinglePoolProvider(providerName, entry, entry.poolRouter, "provider-inline", warnings));
		}
	}

	if (isRecord(parsed.poolRouter) && isRecord(parsed.poolRouter.providers)) {
		for (const [providerName, entry] of Object.entries(parsed.poolRouter.providers)) {
			if (!isRecord(entry)) continue;
			const routerRecord = isRecord(entry.poolRouter) ? entry.poolRouter : entry;
			register(parseSinglePoolProvider(providerName, entry, routerRecord, "top-level", warnings));
		}
	}

	return { pools, warnings };
}

export function resolveDefaultModelsPath(env: Readonly<Record<string, string | undefined>> = process.env): string {
	const explicitDir = env.PI_CODING_AGENT_DIR?.trim();
	const home = os.homedir();
	if (explicitDir) {
		const expanded =
			explicitDir === "~"
				? home
				: explicitDir.startsWith("~/") || explicitDir.startsWith("~\\")
					? path.join(home, explicitDir.slice(2))
					: path.resolve(explicitDir);
		return path.join(expanded, "models.yml");
	}
	const configDir = env.PI_CONFIG_DIR?.trim() || ".omp";
	return path.join(home, configDir, "agent", "models.yml");
}

export function resolveDefaultStateDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
	return path.join(path.dirname(resolveDefaultModelsPath(env)), "omp-pool-router");
}

export function loadPoolRouterConfigFromFile(filePath: string): ParsedPoolRouterConfig {
	if (!fs.existsSync(filePath)) {
		return { pools: [], warnings: [] };
	}
	return parseModelsYamlForPoolRouter(fs.readFileSync(filePath, "utf8"));
}

export function resolveConfigValue(
	raw: string | undefined,
	env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
	if (!raw) return undefined;
	if (raw.startsWith("!")) {
		const command = raw.slice(1).trim();
		if (!command) return undefined;
		try {
			const out = execSync(command, { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
			return out.length > 0 ? out : undefined;
		} catch {
			return undefined;
		}
	}
	const envVal = env[raw];
	if (envVal !== undefined && envVal.length > 0) return envVal;
	return raw;
}

export function resolveHeaders(
	headers: Readonly<Record<string, string>> | undefined,
	env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> | undefined {
	if (!headers) return undefined;
	const resolved: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		const next = resolveConfigValue(value, env);
		if (next !== undefined) resolved[key] = next;
	}
	return Object.keys(resolved).length > 0 ? resolved : undefined;
}

function mergeCompat(...layers: readonly (Readonly<Record<string, unknown>> | undefined)[]): Record<string, unknown> | undefined {
	let merged: Record<string, unknown> | undefined;
	for (const layer of layers) {
		if (!layer) continue;
		merged = { ...(merged ?? {}), ...layer };
	}
	return merged;
}

function buildResolvedCompat(api: Api, overrides: Readonly<Record<string, unknown>> | undefined): Model<Api>["compat"] {
	const base: Record<string, unknown> =
		api === "anthropic-messages"
			? {
					supportsContextManagement: false,
					supportsEagerToolInputStreaming: false,
					allowAnthropicHeaderOverrides: false,
					requiresToolResultId: false,
					replayUnsignedThinking: false,
					requiresThinkingPresence: false,
					supportsEffort: false,
					supportsTaskBudget: false,
					supportsAdaptiveThinking: false,
					supportsInterleavedThinking: false,
					supportsOutputConfigEffort: false,
				}
			: {
					supportsStore: false,
					supportsDeveloperRole: false,
					supportsMultipleSystemMessages: true,
					supportsReasoningEffort: false,
					supportsUsageInStreaming: true,
					supportsToolChoice: true,
					supportsForcedToolChoice: true,
					supportsNamedToolChoice: true,
					maxTokensField: "max_completion_tokens",
					toolStrictMode: "none",
					isVercelGatewayHost: false,
					supportsPromptCacheKey: false,
					dropThinkingWhenReasoningEffort: false,
					officialEndpoint: false,
					connectionBoundNativeHistory: false,
					storeResponses: false,
					supportsPromptCacheBreakpoints: false,
					supportsLongPromptCacheRetention: false,
					supportsImageDetailOriginal: false,
					supportsObfuscationOptOut: false,
					isOpenRouterHost: false,
					alwaysSendMaxTokens: false,
					uncachedInstructions: false,
					retryWithoutStrictOnGrammarError: false,
				};
	// SAFETY: anthropic-messages gets the Anthropic base and every other api the OpenAI chat-completions base; models.yml compat overrides merge over it as authored, unvalidated
	return { ...base, ...(overrides ?? {}) } as unknown as Model<Api>["compat"];
}

function mergeHeaders(...layers: readonly (Readonly<Record<string, string>> | undefined)[]): Record<string, string> | undefined {
	let merged: Record<string, string> | undefined;
	for (const layer of layers) {
		if (!layer) continue;
		merged = { ...(merged ?? {}), ...layer };
	}
	return merged;
}

export interface ResolvedModelConfig {
	readonly id: string;
	readonly name: string;
	readonly api: Api;
	readonly baseUrl: string;
	readonly reasoning: boolean;
	readonly thinking?: Model<Api>["thinking"];
	readonly input: ("text" | "image")[];
	readonly supportsTools: boolean;
	readonly contextWindow: number;
	readonly maxContextWindow?: number;
	readonly maxTokens: number;
	readonly omitMaxOutputTokens?: boolean;
	readonly preferWebsockets?: boolean;
	readonly headers?: Record<string, string>;
	readonly compat?: Record<string, unknown>;
}

export function resolveModelConfig(pool: PoolProviderConfig, hint: DiscoveredModelHint): ResolvedModelConfig {
	const staticDef = pool.models.find((item) => item.id === hint.id);
	const matchedRule = pool.modelRules.find((rule) => new RegExp(rule.match).test(hint.id));
	const exactOverride = pool.modelOverrides[hint.id];

	const api = exactOverride?.api ?? matchedRule?.api ?? staticDef?.api ?? hint.api ?? pool.api;
	const baseUrl = exactOverride?.baseUrl ?? matchedRule?.baseUrl ?? staticDef?.baseUrl ?? pool.baseUrl;
	const name = exactOverride?.name ?? matchedRule?.name ?? staticDef?.name ?? hint.name ?? hint.id;
	const reasoning = exactOverride?.reasoning ?? matchedRule?.reasoning ?? staticDef?.reasoning ?? hint.reasoning ?? true;
	const thinking = exactOverride?.thinking ?? matchedRule?.thinking ?? staticDef?.thinking;
	const input = [...(exactOverride?.input ?? matchedRule?.input ?? staticDef?.input ?? hint.input ?? ["text"])];
	const supportsTools =
		exactOverride?.supportsTools ?? matchedRule?.supportsTools ?? staticDef?.supportsTools ?? hint.supportsTools ?? true;
	const contextWindow =
		exactOverride?.contextWindow ?? matchedRule?.contextWindow ?? staticDef?.contextWindow ?? hint.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
	const maxContextWindow = exactOverride?.maxContextWindow ?? matchedRule?.maxContextWindow ?? staticDef?.maxContextWindow;
	const maxTokens = exactOverride?.maxTokens ?? matchedRule?.maxTokens ?? staticDef?.maxTokens ?? hint.maxTokens ?? DEFAULT_MAX_TOKENS;
	const omitMaxOutputTokens = exactOverride?.omitMaxOutputTokens ?? matchedRule?.omitMaxOutputTokens ?? staticDef?.omitMaxOutputTokens;
	const preferWebsockets = exactOverride?.preferWebsockets ?? matchedRule?.preferWebsockets ?? staticDef?.preferWebsockets;

	return {
		id: hint.id,
		name,
		api,
		baseUrl,
		reasoning,
		thinking,
		input,
		supportsTools,
		contextWindow,
		maxContextWindow,
		maxTokens,
		omitMaxOutputTokens,
		preferWebsockets,
		headers: mergeHeaders(pool.headers, staticDef?.headers, matchedRule?.headers, exactOverride?.headers),
		compat: mergeCompat(pool.compat, staticDef?.compat, matchedRule?.compat, exactOverride?.compat),
	};
}

export function buildConcreteModel(
	pool: PoolProviderConfig,
	hint: DiscoveredModelHint,
	env: Readonly<Record<string, string | undefined>> = process.env,
): Model<Api> {
	const resolved = resolveModelConfig(pool, hint);
	const headers = resolveHeaders(resolved.headers, env);
	const apiKey = pool.auth === "none" ? undefined : resolveConfigValue(pool.apiKey, env);
	const finalHeaders = pool.authHeader && apiKey ? { ...(headers ?? {}), Authorization: `Bearer ${apiKey}` } : headers;

	return {
		id: resolved.id,
		name: resolved.name,
		api: resolved.api,
		provider: pool.sourceProviderName,
		baseUrl: resolved.baseUrl,
		reasoning: resolved.reasoning,
		thinking: resolved.thinking,
		input: resolved.input,
		supportsTools: resolved.supportsTools,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: resolved.contextWindow,
		maxContextWindow: resolved.maxContextWindow,
		maxTokens: resolved.maxTokens,
		omitMaxOutputTokens: resolved.omitMaxOutputTokens,
		preferWebsockets: resolved.preferWebsockets,
		headers: finalHeaders,
		compat: buildResolvedCompat(resolved.api, resolved.compat),
		identity: { class: "unknown", family: "", revision: "" },
	};
}
