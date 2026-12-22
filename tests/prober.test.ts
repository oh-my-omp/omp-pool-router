import { describe, expect, test } from "bun:test";
import { type Api, type AssistantMessage, createAssistantMessageEventStream, type Model } from "@oh-my-pi/pi-ai";
import { isFastTrackWinner, probeModel } from "../src/prober.ts";
import type { PoolConfig, RankedModelCandidate } from "../src/types.ts";

function makeModel(id: string): Model<Api> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: "test-gw",
		baseUrl: "https://gw.example/v1",
		reasoning: true,
		input: ["text"],
		supportsTools: true,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 16384,
		compat: undefined,
		identity: { class: "unknown", family: "", revision: "" },
	};
}

function emptyAssistantMessage(model: Model<Api>, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: Date.now(),
		...overrides,
	};
}

describe("probeModel", () => {
	test("passes on valid ping tool call and disables/minimizes reasoning effort", async () => {
		const model = makeModel("fast-tool-model");
		let capturedDisableReasoning: boolean | undefined;
		let capturedToolNames: string[] = [];

		const outcome = await probeModel(model, "tool-call", {
			timeoutMs: 1000,
			apiKey: "sk-test",
			streamFn: (_m, context, options) => {
				capturedDisableReasoning = options?.disableReasoning;
				capturedToolNames = (context.tools ?? []).map((t) => t.name);
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					const partial = emptyAssistantMessage(model, {
						content: [{ type: "toolCall", id: "call_1", name: "ping", arguments: {} }],
					});
					stream.push({
						type: "toolcall_end",
						contentIndex: 0,
						toolCall: { type: "toolCall", id: "call_1", name: "ping", arguments: {} },
						partial,
					});
					stream.push({ type: "done", reason: "toolUse", message: partial });
					stream.end(partial);
				});
				return stream;
			},
		});

		expect(capturedDisableReasoning).toBe(true);
		expect(capturedToolNames).toEqual(["ping"]);
		expect(outcome.status).toBe("pass");
		expect(outcome.latencyMs).toBeGreaterThanOrEqual(0);
	});

	test("returns no-tool-call when model responds only with text", async () => {
		const model = makeModel("text-only-model");
		const outcome = await probeModel(model, "tool-call", {
			timeoutMs: 1000,
			streamFn: () => {
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					const msg = emptyAssistantMessage(model, {
						content: [{ type: "text", text: "hello!" }],
						stopReason: "stop",
					});
					stream.push({ type: "done", reason: "stop", message: msg });
					stream.end(msg);
				});
				return stream;
			},
		});

		expect(outcome.status).toBe("no-tool-call");
	});

	test("aborts request and returns timeout when model hangs past timeoutMs", async () => {
		const model = makeModel("hanging-model");
		let signalAborted = false;

		const outcome = await probeModel(model, "tool-call", {
			timeoutMs: 60,
			streamFn: (_m, _ctx, options) => {
				const stream = createAssistantMessageEventStream();
				options?.signal?.addEventListener("abort", () => {
					signalAborted = true;
					const errMsg = emptyAssistantMessage(model, { stopReason: "aborted", errorMessage: "aborted" });
					stream.push({ type: "error", reason: "aborted", error: errMsg });
					stream.end(errMsg);
				});
				return stream;
			},
		});

		expect(signalAborted).toBe(true);
		expect(outcome.status).toBe("timeout");
	});

	test("returns error when stream emits error event", async () => {
		const model = makeModel("broken-model");
		const outcome = await probeModel(model, "tool-call", {
			timeoutMs: 1000,
			streamFn: () => {
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					const errMsg = emptyAssistantMessage(model, { stopReason: "error", errorMessage: "502 Bad Gateway" });
					stream.push({ type: "error", reason: "error", error: errMsg });
					stream.end(errMsg);
				});
				return stream;
			},
		});

		expect(outcome.status).toBe("error");
		if (outcome.status === "error") {
			expect(outcome.error).toContain("502");
		}
	});
});

describe("isFastTrackWinner", () => {
	const poolCfg: PoolConfig = {
		id: "high",
		name: "high",
		key: "high",
		members: { kind: "scored", minScore: 30 },
		probe: "tool-call",
		include: [],
		exclude: [],
		effortOverrides: {},
		fastTrack: { minScore: 45, maxLatencyMs: 1000 },
		contextWindow: 128000,
		maxTokens: 16384,
	};

	const topCandidate: RankedModelCandidate = {
		modelId: "top",
		model: makeModel("top"),
		poolKey: "high",
		source: "ranked",
		score: 55,
		hasEffortOverride: false,
		rankPosition: 1,
	};

	const midCandidate: RankedModelCandidate = {
		...topCandidate,
		modelId: "mid",
		score: 36,
		rankPosition: 4,
	};

	test("accepts fast high-ranked pass and rejects slow or lower-ranked pass", () => {
		expect(isFastTrackWinner(topCandidate, { status: "pass", latencyMs: 600, checkedAt: 1 }, poolCfg)).toBe(true);
		expect(isFastTrackWinner(topCandidate, { status: "pass", latencyMs: 1500, checkedAt: 1 }, poolCfg)).toBe(false);
		expect(isFastTrackWinner(midCandidate, { status: "pass", latencyMs: 400, checkedAt: 1 }, poolCfg)).toBe(false);
		expect(isFastTrackWinner(topCandidate, { status: "timeout", latencyMs: 3000, checkedAt: 1 }, poolCfg)).toBe(false);
	});
});
