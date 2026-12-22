import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	type Context,
	createAssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
	streamSimple,
} from "@oh-my-pi/pi-ai";
import type { PoolRouterEngine } from "./router.ts";
import { resolveEffectiveEffort } from "./tiering.ts";

function contextHasImages(context: Context): boolean {
	for (const message of context.messages) {
		if (!Array.isArray(message.content)) continue;
		for (const part of message.content) {
			if (part.type === "image") return true;
		}
	}
	return false;
}

function buildErrorMessage(model: Model<Api>, message: string, aborted: boolean): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: aborted ? "aborted" : "error",
		errorMessage: message,
		timestamp: Date.now(),
	};
}

export function createPoolStreamSimple(engine: PoolRouterEngine) {
	return function poolStreamSimple(
		placeholderModel: Model<Api>,
		context: Context,
		options?: SimpleStreamOptions,
	): AssistantMessageEventStream {
		const outer = createAssistantMessageEventStream();
		const delegate = engine.streamFn ?? streamSimple;

		void (async () => {
			const resolved = engine.resolvePlaceholder(placeholderModel.provider, placeholderModel.id);
			if (!resolved) {
				const err = buildErrorMessage(
					placeholderModel,
					`Unknown pool placeholder "${placeholderModel.provider}/${placeholderModel.id}"`,
					false,
				);
				outer.push({ type: "error", reason: "error", error: err });
				outer.end(err);
				return;
			}

			const { config, pool } = resolved;
			const poolKey = pool.key;
			const poolId = pool.id;
			const sessionKey = options?.sessionId;
			const tried = new Set<string>();
			const requiresImage = contextHasImages(context);
			let lastErrorText = `All models in pool "${config.virtualProviderName}/${poolId}" failed`;

			while (true) {
				let ordered: Awaited<ReturnType<PoolRouterEngine["waitAndGetOrderedCandidates"]>>;
				try {
					ordered = await engine.waitAndGetOrderedCandidates(config.virtualProviderName, poolKey, {
						sessionKey,
						requiresImage,
						excludeModelIds: tried,
						signal: options?.signal,
					});
				} catch (error) {
					const aborted = Boolean(options?.signal?.aborted);
					const msg =
						tried.size > 0
							? `${lastErrorText} (tried ${tried.size} model(s) in ${config.virtualProviderName}/${poolId})`
							: error instanceof Error
								? error.message
								: String(error);
					const errMsg = buildErrorMessage(placeholderModel, msg, aborted);
					outer.push({ type: "error", reason: aborted ? "aborted" : "error", error: errMsg });
					outer.end(errMsg);
					return;
				}

				const candidate = ordered.candidates[0];
				if (!candidate) {
					const errMsg = buildErrorMessage(placeholderModel, lastErrorText, false);
					outer.push({ type: "error", reason: "error", error: errMsg });
					outer.end(errMsg);
					return;
				}

				tried.add(candidate.modelId);
				const effort = resolveEffectiveEffort({
					configuredEffort: candidate.configuredEffort,
					hasEffortOverride: candidate.hasEffortOverride,
					callerReasoning: options?.reasoning,
					callerDisableReasoning: options?.disableReasoning,
					modelSupportsReasoning: candidate.model.reasoning,
				});

				const apiKey = engine.resolveApiKey(config);
				const startedAt = performance.now();
				let firstTokenAt: number | undefined;
				let bufferedStart: AssistantMessageEvent | undefined;
				let forwarded = false;

				const flushStart = (): void => {
					if (bufferedStart) {
						outer.push(bufferedStart);
						bufferedStart = undefined;
					}
					forwarded = true;
				};

				try {
					const inner = delegate(candidate.model, context, {
						...options,
						apiKey,
						reasoning: effort.reasoning,
						disableReasoning: effort.disableReasoning,
					});

					let failedBeforeOutput = false;

					for await (const event of inner) {
						if (event.type === "start") {
							bufferedStart = event;
							continue;
						}
						if (event.type === "error") {
							const aborted = Boolean(options?.signal?.aborted) || event.reason === "aborted";
							const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
							const errText = event.error.errorMessage ?? `stream ${event.reason}`;
							lastErrorText = `${candidate.modelId}: ${errText}`;

							if (!aborted) {
								engine.store.recordRequestResult(
									config.virtualProviderName,
									candidate.modelId,
									{ ok: false, durationMs, error: errText },
									config.blacklist,
								);
								engine.clearSticky(config.virtualProviderName, poolKey, sessionKey, candidate.modelId);
							}

							if (!aborted && !forwarded) {
								failedBeforeOutput = true;
								break;
							}

							flushStart();
							outer.push(event);
							outer.end(event.error);
							return;
						}

						if (event.type === "done") {
							const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
							const ttftMs = firstTokenAt !== undefined ? Math.max(0, Math.round(firstTokenAt - startedAt)) : durationMs;
							engine.store.recordRequestResult(
								config.virtualProviderName,
								candidate.modelId,
								{ ok: true, ttftMs, durationMs },
								config.blacklist,
							);
							engine.recordSticky(config.virtualProviderName, poolKey, sessionKey, candidate.modelId);
							engine.notifyRoute({
								virtualProvider: config.virtualProviderName,
								poolKey,
								poolId,
								candidate,
								sessionKey,
							});
							flushStart();
							outer.push(event);
							outer.end(event.message);
							return;
						}

						if (firstTokenAt === undefined) {
							firstTokenAt = performance.now();
							engine.notifyRoute({
								virtualProvider: config.virtualProviderName,
								poolKey,
								poolId,
								candidate,
								sessionKey,
							});
						}
						flushStart();
						outer.push(event);
					}

					if (failedBeforeOutput) continue;

					const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
					const fallbackErr = buildErrorMessage(candidate.model, "Upstream stream ended without terminal event", false);
					engine.store.recordRequestResult(
						config.virtualProviderName,
						candidate.modelId,
						{ ok: false, durationMs, error: fallbackErr.errorMessage },
						config.blacklist,
					);
					engine.clearSticky(config.virtualProviderName, poolKey, sessionKey, candidate.modelId);
					if (!forwarded) continue;
					outer.push({ type: "error", reason: "error", error: fallbackErr });
					outer.end(fallbackErr);
					return;
				} catch (error) {
					const aborted = Boolean(options?.signal?.aborted);
					const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
					const errText = error instanceof Error ? error.message : String(error);
					lastErrorText = `${candidate.modelId}: ${errText}`;

					if (!aborted) {
						engine.store.recordRequestResult(
							config.virtualProviderName,
							candidate.modelId,
							{ ok: false, durationMs, error: errText },
							config.blacklist,
						);
						engine.clearSticky(config.virtualProviderName, poolKey, sessionKey, candidate.modelId);
					}

					if (!aborted && !forwarded) continue;

					const errMsg = buildErrorMessage(placeholderModel, lastErrorText, aborted);
					outer.push({ type: "error", reason: aborted ? "aborted" : "error", error: errMsg });
					outer.end(errMsg);
					return;
				}
			}
		})();

		return outer;
	};
}
