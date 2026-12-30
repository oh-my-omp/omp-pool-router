import { type Api, type Model, NO_AUTH_SENTINEL } from "@oh-my-pi/pi-ai";
import { resolveConfigValue } from "./config.ts";
import { discoverPoolModels } from "./discovery.ts";
import { isFastTrackWinner, probeModel, type StreamSimpleFn } from "./prober.ts";
import type { PoolStateStore } from "./state-store.ts";
import { assignModelPools } from "./tiering.ts";
import type {
	DiscoveredModelHint,
	ModelCatalogSource,
	PoolConfig,
	PoolProviderConfig,
	ProbeKind,
	ProbeOutcome,
	RankedModelCandidate,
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
	readonly poolKey: string;
	readonly poolId: string;
	readonly candidate: RankedModelCandidate;
	readonly sessionKey?: string;
}

export interface ProviderProbeSnapshot {
	readonly config: PoolProviderConfig;
	readonly probing: boolean;
	readonly discoveredCount: number;
	readonly unrankedCount: number;
	readonly lastError: string | null;
	readonly candidates: ReadonlyMap<string, readonly RankedModelCandidate[]>;
	readonly probeResults: Readonly<Record<ProbeKind, ReadonlyMap<string, ProbeOutcome>>>;
	readonly fastTrackWinners: ReadonlyMap<string, string>;
}

interface ProviderRuntimeState {
	readonly config: PoolProviderConfig;
	probing: boolean;
	probeStarted: boolean;
	discoveredCount: number;
	unrankedCount: number;
	lastError: string | null;
	candidates: ReadonlyMap<string, readonly RankedModelCandidate[]>;
	probeResults: Record<ProbeKind, Map<string, ProbeOutcome>>;
	fastTrackWinners: Map<string, string>;
	poolReady: Map<string, Deferred>;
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

function emptyProbeResults(): Record<ProbeKind, Map<string, ProbeOutcome>> {
	return { "tool-call": new Map(), text: new Map() };
}

function pendingPools(config: PoolProviderConfig): Map<string, Deferred> {
	return new Map(Object.keys(config.pools).map((key) => [key, createDeferred()]));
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
			candidates: new Map(),
			probeResults: emptyProbeResults(),
			fastTrackWinners: new Map(),
			poolReady: pendingPools(config),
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
		this.#lastRouteByPool.set(`${decision.virtualProvider}/${decision.poolKey}`, decision);
		for (const listener of this.#routeListeners) listener(decision);
	}

	getLastRoute(virtualProvider: string, poolKey: string): RouteDecision | undefined {
		return this.#lastRouteByPool.get(`${virtualProvider}/${poolKey}`);
	}

	getPools(): readonly PoolProviderConfig[] {
		return [...this.#states.values()].map((state) => state.config);
	}

	resolvePlaceholder(
		virtualProvider: string,
		placeholderId: string,
	): { readonly config: PoolProviderConfig; readonly pool: PoolConfig } | undefined {
		const state = this.#states.get(virtualProvider);
		if (!state) return undefined;
		const pool = Object.values(state.config.pools).find((cfg) => cfg.id === placeholderId);
		return pool ? { config: state.config, pool } : undefined;
	}

	resolveApiKey(config: PoolProviderConfig): string | undefined {
		if (config.auth === "none") return NO_AUTH_SENTINEL;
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
			fastTrackWinners: new Map(state.fastTrackWinners),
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
		state.fastTrackWinners = new Map();
		state.poolReady = pendingPools(state.config);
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
			state.candidates = assigned.pools;
			state.unrankedCount = assigned.unrankedIds.length;

			const uniqueToProbe = new Map<string, { candidate: RankedModelCandidate; kind: ProbeKind; pools: PoolConfig[] }>();
			const now = Date.now();
			for (const pool of Object.values(config.pools)) {
				const kind = pool.probe;
				for (const candidate of state.candidates.get(pool.key) ?? []) {
					const banState = this.#store.getBlacklistState(config.virtualProviderName, candidate.modelId, now);
					if (banState.kind === "blocked") continue;
					const key = `${kind}:${candidate.modelId}`;
					const existing = uniqueToProbe.get(key);
					if (existing) {
						existing.pools.push(pool);
					} else {
						uniqueToProbe.set(key, { candidate, kind, pools: [pool] });
					}
				}
			}

			const apiKey = this.resolveApiKey(config);

			const unsettled = new Map<string, { remaining: number; passed: boolean }>();
			for (const { candidate } of uniqueToProbe.values()) {
				const entry = unsettled.get(candidate.modelId);
				if (entry) entry.remaining++;
				else unsettled.set(candidate.modelId, { remaining: 1, passed: false });
			}
			const settle = (modelId: string, outcome: ProbeOutcome): void => {
				const entry = unsettled.get(modelId);
				if (!entry) return;
				entry.remaining--;
				const passed = outcome.status === "pass";
				entry.passed ||= passed;
				if (passed || (entry.remaining === 0 && !entry.passed)) {
					this.#store.recordProbeResult(config.virtualProviderName, modelId, outcome, config.blacklist);
				}
			};

			await Promise.allSettled(
				[...uniqueToProbe.values()].map(async ({ candidate, kind, pools }) => {
					const outcome = await probeModel(candidate.model, kind, {
						timeoutMs: config.probe.timeoutMs,
						apiKey,
						streamFn: this.#streamFn,
					});
					state.probeResults[kind].set(candidate.modelId, outcome);
					settle(candidate.modelId, outcome);

					for (const pool of pools) {
						const poolCandidate = state.candidates.get(pool.key)?.find((item) => item.modelId === candidate.modelId);
						if (!poolCandidate) continue;
						if (!state.fastTrackWinners.has(pool.key) && isFastTrackWinner(poolCandidate, outcome, pool)) {
							state.fastTrackWinners.set(pool.key, poolCandidate.modelId);
							state.poolReady.get(pool.key)?.resolve();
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
			for (const ready of state.poolReady.values()) ready.resolve();
			state.allSettled.resolve();
		}
	}

	recordSticky(virtualProvider: string, poolKey: string, sessionKey: string | undefined, modelId: string): void {
		if (!sessionKey) return;
		this.#stickyBySession.set(`${virtualProvider}|${poolKey}|${sessionKey}`, modelId);
	}

	clearSticky(virtualProvider: string, poolKey: string, sessionKey: string | undefined, modelId?: string): void {
		if (!sessionKey) return;
		const key = `${virtualProvider}|${poolKey}|${sessionKey}`;
		if (modelId === undefined || this.#stickyBySession.get(key) === modelId) {
			this.#stickyBySession.delete(key);
		}
	}

	async waitAndGetOrderedCandidates(
		virtualProvider: string,
		poolKey: string,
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

		const pool = state.config.pools[poolKey];
		const ready = state.poolReady.get(poolKey);
		if (!pool || !ready) {
			throw new Error(`Pool "${virtualProvider}/${poolKey}" is not registered`);
		}

		await awaitAbortable(ready.promise, options.signal);

		const now = Date.now();
		const poolCandidates = state.candidates.get(poolKey) ?? [];
		const probeResults = state.probeResults[pool.probe];
		const passing = poolCandidates.filter((candidate) => {
			if (options.excludeModelIds?.has(candidate.modelId)) return false;
			const outcome = probeResults.get(candidate.modelId);
			if (outcome?.status !== "pass") return false;
			const banState = this.#store.getBlacklistState(virtualProvider, candidate.modelId, now);
			return banState.kind !== "blocked";
		});

		if (passing.length === 0) {
			const total = poolCandidates.length;
			let timedOut = 0;
			let failed = 0;
			let blacklisted = 0;
			for (const candidate of poolCandidates) {
				if (this.#store.getBlacklistState(virtualProvider, candidate.modelId, now).kind === "blocked") {
					blacklisted++;
					continue;
				}
				const outcome = probeResults.get(candidate.modelId);
				if (outcome?.status === "timeout") timedOut++;
				else if (outcome && outcome.status !== "pass") failed++;
			}
			const extra = state.lastError ? ` (discovery/probe error: ${state.lastError})` : "";
			throw new Error(
				`Pool "${virtualProvider}/${pool.id}" has no available models (candidates: ${total}, timed out: ${timedOut}, probe failed: ${failed}, blacklisted: ${blacklisted})${extra}`,
			);
		}

		const imagePreferred =
			options.requiresImage && passing.some((c) => c.model.input.includes("image"))
				? passing.filter((c) => c.model.input.includes("image"))
				: passing;

		const stickyKey = options.sessionKey ? `${virtualProvider}|${poolKey}|${options.sessionKey}` : undefined;
		const stickyModelId = stickyKey ? this.#stickyBySession.get(stickyKey) : undefined;
		const fastTrackId = state.fastTrackWinners.get(poolKey);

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
