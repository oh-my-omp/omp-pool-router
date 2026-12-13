import * as fs from "node:fs";
import * as path from "node:path";
import type { Api } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI, ExtensionContext, ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import { getPluginSettings } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { tr } from "./omomp-shared/i18n.ts";
import manifest from "./package.json";
import { handlePoolRouterCommand } from "./src/command.ts";
import { loadPoolRouterConfigFromFile, resolveDefaultModelsPath, resolveDefaultStateDir } from "./src/config.ts";
import type { StreamSimpleFn } from "./src/prober.ts";
import { PoolRouterEngine } from "./src/router.ts";
import { PoolStateStore } from "./src/state-store.ts";
import { createPoolStreamSimple } from "./src/stream.ts";
import { type DiscoveredModelHint, type ModelCatalogSource, type PoolProviderConfig, toPiEffort } from "./src/types.ts";

export const POOL_ROUTER_API = "omp-pool-router" as Api;
const PLUGIN_NAME = manifest.name;
const STATUS_KEY = "omp-pool-router";

interface ProcessRuntime {
	readonly fingerprint: string;
	readonly modelsPath: string;
	readonly stateDir: string;
	readonly store: PoolStateStore;
	readonly engine: PoolRouterEngine;
	readonly streamSimple: ReturnType<typeof createPoolStreamSimple>;
}

let activeRuntime: ProcessRuntime | undefined;

export function resetProcessRuntimeForTests(): void {
	if (activeRuntime) {
		activeRuntime.store.close();
		activeRuntime = undefined;
	}
}

export interface PoolRouterExtensionOverrides {
	readonly modelsPath?: string;
	readonly stateDir?: string;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly streamFn?: StreamSimpleFn;
	readonly modelCatalog?: ModelCatalogSource;
	readonly discoverModels?: (pool: PoolProviderConfig) => Promise<readonly DiscoveredModelHint[]>;
}

function fileFingerprint(filePath: string): string {
	try {
		const stat = fs.statSync(filePath);
		return `${filePath}:${stat.size}:${stat.mtimeMs}`;
	} catch {
		return `${filePath}:missing`;
	}
}

function getOrCreateRuntime(
	modelsPath: string,
	stateDir: string,
	overrides: PoolRouterExtensionOverrides,
	logger: ExtensionAPI["logger"],
): ProcessRuntime {
	const fp = fileFingerprint(modelsPath);
	if (activeRuntime && activeRuntime.fingerprint === fp && activeRuntime.stateDir === stateDir) {
		return activeRuntime;
	}

	const parsed = loadPoolRouterConfigFromFile(modelsPath);
	for (const warning of parsed.warnings) {
		logger.warn("omp-pool-router config warning", { warning });
	}

	const store =
		activeRuntime && activeRuntime.stateDir === stateDir ? activeRuntime.store : new PoolStateStore(path.join(stateDir, "state.db"));

	if (activeRuntime && activeRuntime.store !== store) {
		activeRuntime.store.close();
	}

	const engine = new PoolRouterEngine({
		pools: parsed.pools,
		store,
		streamFn: overrides.streamFn,
		modelCatalog: overrides.modelCatalog,
		discoverModels: overrides.discoverModels,
		env: overrides.env,
		onLog: (level, message, data) => {
			if (level === "warn") logger.warn(message, data);
			else if (level === "debug") logger.debug(message, data);
			else logger.info(message, data);
		},
	});
	const streamSimple = createPoolStreamSimple(engine);
	activeRuntime = { fingerprint: fp, modelsPath, stateDir, store, engine, streamSimple };
	return activeRuntime;
}

function buildPlaceholderModelConfigs(pool: PoolProviderConfig): ProviderModelConfig[] {
	return (["high", "low"] as const).map((tier) => {
		const tierCfg = pool.pools[tier];
		return {
			id: tierCfg.id,
			name: tierCfg.name,
			api: POOL_ROUTER_API,
			reasoning: true,
			thinking: {
				mode: "effort",
				efforts: (["minimal", "low", "medium", "high", "xhigh"] as const).map(toPiEffort),
			},
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: tierCfg.contextWindow,
			maxTokens: tierCfg.maxTokens,
		};
	});
}

function registerPoolsOnHost(pi: ExtensionAPI, runtime: ProcessRuntime): void {
	for (const pool of runtime.engine.getPools()) {
		pi.registerProvider(pool.virtualProviderName, {
			baseUrl: pool.baseUrl,
			apiKey: "omp-pool-router-managed",
			api: POOL_ROUTER_API,
			streamSimple: runtime.streamSimple,
			models: buildPlaceholderModelConfigs(pool),
		});
	}
}

export function createPoolRouterExtension(overrides: PoolRouterExtensionOverrides = {}) {
	return function poolRouterExtension(pi: ExtensionAPI): void {
		const env = overrides.env ?? process.env;
		const initialModelsPath = overrides.modelsPath ?? env.OMP_POOL_ROUTER_MODELS_PATH?.trim() ?? resolveDefaultModelsPath(env);
		const stateDir = overrides.stateDir ?? resolveDefaultStateDir(env);

		let runtime = getOrCreateRuntime(initialModelsPath, stateDir, overrides, pi.logger);
		registerPoolsOnHost(pi, runtime);
		if (runtime.engine.getPools().length > 0) {
			runtime.engine.startStartupProbes();
		}

		let removeRouteListener: (() => void) | undefined;

		const updateStatusLine = (ctx: ExtensionContext): void => {
			if (ctx.mode !== "tui" || ctx.agent.kind !== "main") return;
			const currentModel = ctx.model;
			if (!currentModel) {
				ctx.ui.setStatus(STATUS_KEY, undefined);
				return;
			}
			const resolved = runtime.engine.resolvePlaceholder(currentModel.provider, currentModel.id);
			if (!resolved) {
				ctx.ui.setStatus(STATUS_KEY, undefined);
				return;
			}
			const last = runtime.engine.getLastRoute(resolved.config.virtualProviderName, resolved.tier);
			const text = last
				? `${last.virtualProvider}/${last.tierId} -> ${last.candidate.modelId}`
				: `${resolved.config.virtualProviderName}/${resolved.config.pools[resolved.tier].id}`;
			ctx.ui.setStatus(STATUS_KEY, text);
		};

		const bindSessionUi = (ctx: ExtensionContext): void => {
			removeRouteListener?.();
			removeRouteListener = undefined;
			if (ctx.mode !== "tui" || ctx.agent.kind !== "main") return;
			updateStatusLine(ctx);
			removeRouteListener = runtime.engine.onRoute(() => updateStatusLine(ctx));
		};

		pi.registerCommand("pool-router", {
			description: tr(
				"Inspect and manage omp-pool-router pools, latency/error stats, probes, and global blacklist",
				"查看和管理 omp-pool-router 池子、延迟/错误率统计、探测状态与全局黑名单",
			),
			getArgumentCompletions: (prefix) => {
				const subcommands = ["status", "probe", "blacklist", "ban", "unban"];
				const trimmed = prefix.trim().toLowerCase();
				if (trimmed.includes(" ")) return null;
				const matches = subcommands.filter((item) => item.startsWith(trimmed)).map((item) => ({ value: item, label: item }));
				return matches.length > 0 ? matches : null;
			},
			handler: (args, ctx) => handlePoolRouterCommand(runtime.engine, args, ctx),
		});

		pi.on("session_start", async (_event, ctx) => {
			if (!overrides.modelsPath) {
				try {
					const settings = await getPluginSettings(PLUGIN_NAME, ctx.cwd);
					const customPath = typeof settings.modelsPath === "string" ? settings.modelsPath.trim() : "";
					if (customPath.length > 0 && customPath !== runtime.modelsPath) {
						runtime = getOrCreateRuntime(customPath, stateDir, overrides, pi.logger);
						registerPoolsOnHost(pi, runtime);
						if (runtime.engine.getPools().length > 0) {
							runtime.engine.startStartupProbes();
						}
					}
				} catch {}
			}
			if (!overrides.modelCatalog) {
				const registry = ctx.modelRegistry;
				runtime.engine.bindModelCatalog(() => registry.getAll());
			}
			bindSessionUi(ctx);
		});

		pi.on("session_switch", (_event, ctx) => bindSessionUi(ctx));
		pi.on("agent_start", (_event, ctx) => updateStatusLine(ctx));
		pi.on("turn_start", (_event, ctx) => updateStatusLine(ctx));
		pi.on("session_shutdown", () => {
			removeRouteListener?.();
			removeRouteListener = undefined;
		});
	};
}

export default createPoolRouterExtension();
