import type { Api, Model } from "@oh-my-pi/pi-ai";
import { resolveConfigValue } from "./config.ts";
import { discoverPoolModels } from "./discovery.ts";
import { isFastTrackWinner, probeModel, type StreamSimpleFn } from "./prober.ts";
import type { PoolStateStore } from "./state-store.ts";
import { assignModelPools } from "./tiering.ts";
import {
	configuredPools,
	type DiscoveredModelHint,
	type ModelCatalogSource,
	POOL_TIERS,
	type PoolProviderConfig,
	type PoolTier,
	PROBE_KIND_BY_TIER,
	type ProbeKind,
	type ProbeOutcome,
	type RankedModelCandidate,
} from "./types.ts";

interface Deferred {
	readonly promise: Promise<void>;
	readonly resolve: () => void;
}

function createDeferred(): Deferred {
	let resolveFn!: () => void;
	const promise = new Promise<void>((resolve) => {
		resolveFn = resolve;
	});
	return { promise, resolve: resolveFn };
}

export interface RouteDecision {
	readonly virtualProvider: string;
	readonly tier: PoolTier;
	readonly tierId: string;
	readonly candidate: RankedModelCandidate;
	readonly sessionKey?: string;
}

export interface ProviderProbeSnapshot {
	readonly config: PoolProviderConfig;
	readonly probing: boolean;
	readonly discoveredCount: number;
	readonly unrankedCount: number;
	readonly lastError: string | null;
	readonly candidates: Readonly<Record<PoolTier, readonly RankedModelCandidate[]>>;
	readonly probeResults: Readonly<Record<ProbeKind, ReadonlyMap<string, ProbeOutcome>>>;
	readonly fastTrackWinners: Readonly<Record<PoolTier, string | undefined>>;
}

interface ProviderRuntimeState {
	readonly config: PoolProviderConfig;
	probing: boolean;
	probeStarted: boolean;
	discoveredCount: number;
	unrankedCount: number;
	lastError: string | null;
	candidates: Record<PoolTier, readonly RankedModelCandidate[]>;
	probeResults: Record<ProbeKind, Map<string, ProbeOutcome>>;
	fastTrackWinners: Record<PoolTier, string | undefined>;
	tierReady: Record<PoolTier, Deferred>;
	allSettled: Deferred;
	activeProbeRun: Promise<void> | null;
}

export interface PoolRouterEngineOptions {
	readonly pools: readonly PoolProviderConfig[];
	readonly store: PoolStateStore;
	readonly streamFn?: StreamSimpleFn;
	readonly modelCatalog?: ModelCatalogSource;
	readonly discoverModels?: (pool: PoolProviderConfig) => Promise<readonly DiscoveredModelHint[]>;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly onLog?: (level: "info" | "warn" | "debug", message: string, data?: Record<string, unknown>) => void;
	readonly onRoute?: (decision: RouteDecision) => void;
}

function awaitAbortable(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(new Error("Request aborted"));
	return new Promise<void>((resolve, reject) => {
		const onAbort = () => reject(new Error("Request aborted"));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			() => {
				signal.removeEventListener("abort", onAbort);
				resolve();
			},
			(err) => {
				signal.removeEventListener("abort", onAbort);
				reject(err);
			},
		);
	});
}

function emptyCandidates(): Record<PoolTier, readonly RankedModelCandidate[]> {
	return { high: [], low: [], translate: [] };
}

function emptyProbeResults(): Record<ProbeKind, Map<string, ProbeOutcome>> {
	return { "tool-call": new Map(), text: new Map() };
}

function pendingTiers(): Record<PoolTier, Deferred> {
	return { high: createDeferred(), low: createDeferred(), translate: createDeferred() };
}

function noWinners(): Record<PoolTier, string | undefined> {
	return { high: undefined, low: undefined, translate: undefined };
}

export class PoolRouterEngine {
	readonly #states = new Map<string, ProviderRuntimeState>();
	readonly #store: PoolStateStore;
	readonly #streamFn?: StreamSimpleFn;
	readonly #modelCatalogBound = createDeferred();
	#modelCatalog: ModelCatalogSource = () => [];
	readonly #discoverModels: (pool: PoolProviderConfig) => Promise<readonly DiscoveredModelHint[]>;
	readonly #env: Readonly<Record<string, string | undefined>>;
	readonly #onLog?: PoolRouterEngineOptions["onLog"];
	readonly #routeListeners = new Set<(decision: RouteDecision) => void>();
	readonly #stickyBySession = new Map<string, string>();
	readonly #lastRouteByPool = new Map<string, RouteDecision>();

	constructor(options: PoolRouterEngineOptions) {
		this.#store = options.store;
		this.#streamFn = options.streamFn;
		if (options.modelCatalog) this.bindModelCatalog(options.modelCatalog);
		this.#discoverModels = options.discoverModels ?? ((pool) => discoverPoolModels(pool, { env: this.#env }));
		this.#env = options.env ?? process.env;
		this.#onLog = options.onLog;
		if (options.onRoute) this.#routeListeners.add(options.onRoute);

		for (const config of options.pools) {
			this.#states.set(config.virtualProviderName, this.#createProviderState(config));
		}
	}

	#createProviderState(config: PoolProviderConfig): ProviderRuntimeState {
		return {
			config,
			probing: false,
			probeStarted: false,
			discoveredCount: 0,
			unrankedCount: 0,
			lastError: null,
			candidates: emptyCandidates(),
			probeResults: emptyProbeResults(),
			fastTrackWinners: noWinners(),
			tierReady: pendingTiers(),
			allSettled: createDeferred(),
			activeProbeRun: null,
		};
	}

	get store(): PoolStateStore {
		return this.#store;
	}

	get streamFn(): StreamSimpleFn | undefined {
		return this.#streamFn;
	}

	bindModelCatalog(source: ModelCatalogSource): void {
		this.#modelCatalog = source;
		this.#modelCatalogBound.resolve();
	}

	async #readModelCatalog(): Promise<readonly Model<Api>[]> {
		await this.#modelCatalogBound.promise;
		return this.#modelCatalog();
	}

	onRoute(listener: (decision: RouteDecision) => void): () => void {
		this.#routeListeners.add(listener);
		return () => this.#routeListeners.delete(listener);
	}

	notifyRoute(decision: RouteDecision): void {
		this.#lastRouteByPool.set(`${decision.virtualProvider}/${decision.tier}`, decision);
		for (const listener of this.#routeListeners) listener(decision);
	}

	getLastRoute(virtualProvider: string, tier: PoolTier): RouteDecision | undefined {
		return this.#lastRouteByPool.get(`${virtualProvider}/${tier}`);
	}

	getPools(): readonly PoolProviderConfig[] {
		return [...this.#states.values()].map((state) => state.config);
	}

	resolvePlaceholder(
		virtualProvider: string,
		placeholderId: string,
	): { readonly config: PoolProviderConfig; readonly tier: PoolTier } | undefined {
		const state = this.#states.get(virtualProvider);
		if (!state) return undefined;
		const match = configuredPools(state.config).find(({ tierCfg }) => tierCfg.id === placeholderId);
		return match ? { config: state.config, tier: match.tier } : undefined;
	}

	resolveApiKey(config: PoolProviderConfig): string | undefined {
		if (config.auth === "none") return undefined;
		return resolveConfigValue(config.apiKey, this.#env);
	}

	getSnapshots(): readonly ProviderProbeSnapshot[] {
		return [...this.#states.values()].map((state) => ({
			config: state.config,
			probing: state.probing,
			discoveredCount: state.discoveredCount,
			unrankedCount: state.unrankedCount,
			lastError: state.lastError,
			candidates: state.candidates,
			probeResults: {
				"tool-call": new Map(state.probeResults["tool-call"]),
				text: new Map(state.probeResults.text),
			},
			fastTrackWinners: { ...state.fastTrackWinners },
		}));
	}

	startStartupProbes(): void {
		for (const state of this.#states.values()) {
			if (!state.probeStarted) {
				this.#launchProbeRun(state);
			}
		}
	}

	async reprobeAll(): Promise<void> {
		const runs: Promise<void>[] = [];
		for (const state of this.#states.values()) {
			runs.push(this.#launchProbeRun(state));
		}
		await Promise.allSettled(runs);
	}

	async waitForAllProbes(): Promise<void> {
		await Promise.allSettled([...this.#states.values()].map((state) => state.allSettled.promise));
	}

	#launchProbeRun(state: ProviderRuntimeState): Promise<void> {
		state.probeStarted = true;
		state.probing = true;
		state.lastError = null;
		state.probeResults = emptyProbeResults();
		state.fastTrackWinners = noWinners();
		state.tierReady = pendingTiers();
		state.allSettled = createDeferred();

		const run = this.#executeProbeRun(state);
		state.activeProbeRun = run;
		return run;
	}

	async #executeProbeRun(state: ProviderRuntimeState): Promise<void> {
		const { config } = state;
		try {
			const [catalog, discovered] = await Promise.all([this.#readModelCatalog(), this.#discoverModels(config)]);
			state.discoveredCount = discovered.length;

			const assigned = assignModelPools(config, discovered, catalog, this.#env);
			state.candidates = { high: assigned.high, low: assigned.low, translate: assigned.translate };
			state.unrankedCount = assigned.unrankedIds.length;

			const uniqueToProbe = new Map<string, { candidate: RankedModelCandidate; kind: ProbeKind; tiers: PoolTier[] }>();
			const toolProbed = new Set<string>();
			const now = Date.now();
			for (const tier of POOL_TIERS) {
				const kind = PROBE_KIND_BY_TIER[tier];
				for (const candidate of state.candidates[tier]) {
					const banState = this.#store.getBlacklistState(config.virtualProviderName, candidate.modelId, now);
					if (banState.kind === "blocked") continue;
					if (kind === "tool-call") toolProbed.add(candidate.modelId);
					const key = `${kind}:${candidate.modelId}`;
					const existing = uniqueToProbe.get(key);
					if (existing) {
						existing.tiers.push(tier);
					} else {
						uniqueToProbe.set(key, { candidate, kind, tiers: [tier] });
					}
				}
			}

			const apiKey = this.resolveApiKey(config);

			await Promise.allSettled(
				[...uniqueToProbe.values()].map(async ({ candidate, kind, tiers }) => {
					const outcome = await probeModel(candidate.model, kind, {
						timeoutMs: config.probe.timeoutMs,
						apiKey,
						streamFn: this.#streamFn,
					});
					state.probeResults[kind].set(candidate.modelId, outcome);
					if (kind === "tool-call" || !toolProbed.has(candidate.modelId)) {
						this.#store.recordProbeResult(config.virtualProviderName, candidate.modelId, outcome, config.blacklist);
					}

					for (const tier of tiers) {
						const tierCfg = config.pools[tier];
						const tierCandidate = state.candidates[tier].find((item) => item.modelId === candidate.modelId);
						if (!tierCandidate || !tierCfg) continue;
						if (state.fastTrackWinners[tier] === undefined && isFastTrackWinner(tierCandidate, outcome, tierCfg)) {
							state.fastTrackWinners[tier] = tierCandidate.modelId;
							state.tierReady[tier].resolve();
						}
					}
				}),
			);
		} catch (error) {
			state.lastError = error instanceof Error ? error.message : String(error);
			this.#onLog?.("warn", "omp-pool-router: probe run failed", {
				provider: config.virtualProviderName,
				error: state.lastError,
			});
		} finally {
			state.probing = false;
			for (const tier of POOL_TIERS) state.tierReady[tier].resolve();
			state.allSettled.resolve();
		}
	}

	recordSticky(virtualProvider: string, tier: PoolTier, sessionKey: string | undefined, modelId: string): void {
		if (!sessionKey) return;
		this.#stickyBySession.set(`${virtualProvider}|${tier}|${sessionKey}`, modelId);
	}

	clearSticky(virtualProvider: string, tier: PoolTier, sessionKey: string | undefined, modelId?: string): void {
		if (!sessionKey) return;
		const key = `${virtualProvider}|${tier}|${sessionKey}`;
		if (modelId === undefined || this.#stickyBySession.get(key) === modelId) {
			this.#stickyBySession.delete(key);
		}
	}

	async waitAndGetOrderedCandidates(
		virtualProvider: string,
		tier: PoolTier,
		options: {
			readonly sessionKey?: string;
			readonly requiresImage?: boolean;
			readonly excludeModelIds?: ReadonlySet<string>;
			readonly signal?: AbortSignal;
		} = {},
	): Promise<{ readonly config: PoolProviderConfig; readonly candidates: readonly RankedModelCandidate[] }> {
		const state = this.#states.get(virtualProvider);
		if (!state) {
			throw new Error(`Pool provider "${virtualProvider}" is not registered`);
		}
		if (!state.probeStarted) {
			this.#launchProbeRun(state);
		}

		await awaitAbortable(state.tierReady[tier].promise, options.signal);

		const now = Date.now();
		const tierCandidates = state.candidates[tier];
		const probeResults = state.probeResults[PROBE_KIND_BY_TIER[tier]];
		const passing = tierCandidates.filter((candidate) => {
			if (options.excludeModelIds?.has(candidate.modelId)) return false;
			const outcome = probeResults.get(candidate.modelId);
			if (outcome?.status !== "pass") return false;
			const banState = this.#store.getBlacklistState(virtualProvider, candidate.modelId, now);
			return banState.kind !== "blocked";
		});

		if (passing.length === 0) {
			const total = tierCandidates.length;
			let timedOut = 0;
			let failed = 0;
			let blacklisted = 0;
			for (const candidate of tierCandidates) {
				if (this.#store.getBlacklistState(virtualProvider, candidate.modelId, now).kind === "blocked") {
					blacklisted++;
					continue;
				}
				const outcome = probeResults.get(candidate.modelId);
				if (outcome?.status === "timeout") timedOut++;
				else if (outcome && outcome.status !== "pass") failed++;
			}
			const tierId = state.config.pools[tier]?.id ?? tier;
			const extra = state.lastError ? ` (discovery/probe error: ${state.lastError})` : "";
			throw new Error(
				`Pool "${virtualProvider}/${tierId}" has no available models (candidates: ${total}, timed out: ${timedOut}, probe failed: ${failed}, blacklisted: ${blacklisted})${extra}`,
			);
		}

		const imagePreferred =
			options.requiresImage && passing.some((c) => c.model.input.includes("image"))
				? passing.filter((c) => c.model.input.includes("image"))
				: passing;

		const stickyKey = options.sessionKey ? `${virtualProvider}|${tier}|${options.sessionKey}` : undefined;
		const stickyModelId = stickyKey ? this.#stickyBySession.get(stickyKey) : undefined;
		const fastTrackId = state.fastTrackWinners[tier];

		const weightedScore = (candidate: RankedModelCandidate): number => {
			const baseRankScore = candidate.score ?? 0;
			const metrics = this.#store.getMetrics(virtualProvider, candidate.modelId, state.config.blacklist.windowSize);
			const probe = probeResults.get(candidate.modelId);
			const errorPenalty = metrics ? metrics.errorRate * 25 : 0;
			const latencyMs = metrics?.avgTtftMs ?? (probe?.status === "pass" ? probe.latencyMs : 1000);
			const latencyPenalty = Math.min(5, latencyMs / 1500);
			return baseRankScore - errorPenalty - latencyPenalty;
		};

		const ordered = [...imagePreferred].sort((a, b) => {
			if (state.probing && fastTrackId) {
				if (a.modelId === fastTrackId) return -1;
				if (b.modelId === fastTrackId) return 1;
			}
			if (stickyModelId) {
				if (a.modelId === stickyModelId) return -1;
				if (b.modelId === stickyModelId) return 1;
			}
			const scoreDiff = weightedScore(b) - weightedScore(a);
			if (Math.abs(scoreDiff) > 0.001) return scoreDiff;
			return a.rankPosition - b.rankPosition;
		});

		return { config: state.config, candidates: ordered };
	}
}
