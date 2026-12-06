import {
	type Api,
	type AssistantMessageEventStream,
	type Context,
	type Model,
	type SimpleStreamOptions,
	streamSimple,
	type Tool,
} from "@oh-my-pi/pi-ai";
import { type ProbeOutcome, type RankedModelCandidate, type TierPoolConfig, toPiEffort } from "./types.ts";

export type StreamSimpleFn = (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;

export interface ProbeModelOptions {
	readonly timeoutMs: number;
	readonly apiKey?: string;
	readonly streamFn?: StreamSimpleFn;
}

const PING_TOOL: Tool = {
	name: "ping",
	description: "Connectivity check tool. Call immediately with empty arguments.",
	// SAFETY: minimal JSON Schema object matches Tool["parameters"] without extra runtime schema imports
	parameters: {
		type: "object",
		properties: {},
		additionalProperties: false,
	} as unknown as Tool["parameters"],
};

function buildProbeContext(): Context {
	return {
		systemPrompt: ["Call the ping tool immediately with no explanation."],
		messages: [
			{
				role: "user",
				content: "hello",
				timestamp: Date.now(),
			},
		],
		tools: [PING_TOOL],
	};
}

export async function probeModelToolCall(model: Model<Api>, options: ProbeModelOptions): Promise<ProbeOutcome> {
	const startedAt = performance.now();
	const controller = new AbortController();
	let timedOut = false;

	const streamFn = options.streamFn ?? streamSimple;

	const runProbe = async (): Promise<ProbeOutcome> => {
		try {
			const stream = streamFn(model, buildProbeContext(), {
				apiKey: options.apiKey,
				signal: controller.signal,
				disableReasoning: true,
				reasoning: toPiEffort("minimal"),
				maxTokens: 128,
			});

			for await (const event of stream) {
				if (timedOut) break;
				if (event.type === "toolcall_end") {
					const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
					controller.abort();
					return { status: "pass", latencyMs, checkedAt: Date.now() };
				}
				if (event.type === "done") {
					const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
					const hasToolCall = event.message.content.some((block) => block.type === "toolCall");
					return hasToolCall
						? { status: "pass", latencyMs, checkedAt: Date.now() }
						: { status: "no-tool-call", latencyMs, checkedAt: Date.now() };
				}
				if (event.type === "error") {
					const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
					if (timedOut) {
						return { status: "timeout", latencyMs, checkedAt: Date.now() };
					}
					return {
						status: "error",
						latencyMs,
						error: event.error.errorMessage ?? `stream ${event.reason}`,
						checkedAt: Date.now(),
					};
				}
			}

			const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
			if (timedOut) {
				return { status: "timeout", latencyMs, checkedAt: Date.now() };
			}
			return { status: "no-tool-call", latencyMs, checkedAt: Date.now() };
		} catch (error) {
			const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
			if (timedOut) {
				return { status: "timeout", latencyMs, checkedAt: Date.now() };
			}
			return {
				status: "error",
				latencyMs,
				error: error instanceof Error ? error.message : String(error),
				checkedAt: Date.now(),
			};
		}
	};

	const timeoutPromise = new Promise<ProbeOutcome>((resolve) => {
		const timer = setTimeout(() => {
			timedOut = true;
			controller.abort();
			resolve({
				status: "timeout",
				latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
				checkedAt: Date.now(),
			});
		}, options.timeoutMs);
		controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
	});

	const outcome = await Promise.race([runProbe(), timeoutPromise]);
	controller.abort();
	return outcome;
}

export function isFastTrackWinner(candidate: RankedModelCandidate, outcome: ProbeOutcome, tierCfg: TierPoolConfig): boolean {
	if (outcome.status !== "pass") return false;
	if (outcome.latencyMs > tierCfg.fastTrack.maxLatencyMs) return false;
	if (tierCfg.fastTrack.minScore !== undefined) {
		return candidate.score !== null && candidate.score >= tierCfg.fastTrack.minScore;
	}
	if (tierCfg.fastTrack.topN !== undefined) {
		return candidate.rankPosition <= tierCfg.fastTrack.topN;
	}
	return false;
}
