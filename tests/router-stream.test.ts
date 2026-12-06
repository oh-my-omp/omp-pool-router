import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	createAssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
} from "@oh-my-pi/pi-ai";
import { parseModelsYamlForPoolRouter } from "../src/config.ts";
import { PoolRouterEngine } from "../src/router.ts";
import { PoolStateStore } from "../src/state-store.ts";
import { createPoolStreamSimple } from "../src/stream.ts";
import { type DiscoveredModelHint, type RankEntry, toPiEffort } from "../src/types.ts";

const tempDirs: string[] = [];

function createTempStore(): PoolStateStore {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pool-router-engine-"));
	tempDirs.push(dir);
	return new PoolStateStore(path.join(dir, "state.db"));
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

function makeAssistant(model: Model<Api>, text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

function makeToolCallMessage(model: Model<Api>): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id: "call_ping", name: "ping", arguments: {} }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 5,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 10,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: Date.now(),
	};
}

const baseYaml = `
providers:
  acme-pool:
    baseUrl: https://pool.acme.example/v1
    api: openai-completions
    apiKey: sk-test
    discovery:
      type: proxy
    modelOverrides:
      gpt-6.2-astra:
        api: openai-responses
    poolRouter:
      provider: acme
      pools:
        high:
          id: high
          minScore: 30
          defaultEffort: high
          effortOverrides:
            grok-4.7: medium
          fastTrack:
            minScore: 50
            maxLatencyMs: 250
        low:
          id: low
          minScore: 15
          defaultEffort: low
          fastTrack:
            topN: 1
            maxLatencyMs: 250
      probe:
        timeoutMs: 350
      blacklist:
        consecutiveFailures: 2
        minSamples: 5
        cooldownHours: [6, 24]
`;

const testRanks: RankEntry[] = [
	{ slug: "gpt-6-2-astra", name: "GPT 6.2 Astra (High)", suffix: "High", intelligenceIndex: 60.29, scores: {} },
	{ slug: "grok-4-7", name: "Grok 4.7 (High)", suffix: "High", intelligenceIndex: 35.18, scores: {} },
	{ slug: "glm-4-7-flash", name: "GLM 4.7 Flash", intelligenceIndex: 20.0, scores: {} },
];

const testDiscovered: DiscoveredModelHint[] = [
	{ id: "gpt-6.2-astra" },
	{ id: "grok-4.7" },
	{ id: "glm-4.7-flash" },
	{ id: "whisper-large-v3" },
];

function makePlaceholderModel(provider: string, id: string): Model<Api> {
	return {
		id,
		name: `${provider}/${id}`,
		api: "omp-pool-router" as Api,
		provider,
		baseUrl: "https://pool.acme.example/v1",
		reasoning: true,
		input: ["text"],
		supportsTools: true,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 16384,
		compat: {} as unknown as Model<Api>["compat"],
		identity: { class: "unknown", family: "", revision: "" },
	};
}

describe("PoolRouterEngine + createPoolStreamSimple", () => {
	test("fast-track high-rank model immediately unblocks first request before slow models time out", async () => {
		const store = createTempStore();
		const pools = parseModelsYamlForPoolRouter(baseYaml).pools;

		const engine = new PoolRouterEngine({
			pools,
			store,
			fetchRanks: async () => testRanks,
			discoverModels: async () => testDiscovered,
			streamFn: (model, context) => {
				const isProbe = (context.tools ?? []).some((t) => t.name === "ping");
				const stream = createAssistantMessageEventStream();
				if (isProbe) {
					if (model.id === "gpt-6.2-astra") {
						setTimeout(() => {
							const msg = makeToolCallMessage(model);
							stream.push({
								type: "toolcall_end",
								contentIndex: 0,
								toolCall: { type: "toolCall", id: "call_ping", name: "ping", arguments: {} },
								partial: msg,
							});
							stream.push({ type: "done", reason: "toolUse", message: msg });
							stream.end(msg);
						}, 20);
					}
					return stream;
				}
				queueMicrotask(() => {
					const msg = makeAssistant(model, `served-by:${model.id}`);
					stream.push({ type: "start", partial: msg });
					stream.push({ type: "text_delta", contentIndex: 0, delta: `served-by:${model.id}`, partial: msg });
					stream.push({ type: "done", reason: "stop", message: msg });
					stream.end(msg);
				});
				return stream;
			},
		});

		engine.startStartupProbes();
		const routerStream = createPoolStreamSimple(engine);
		const t0 = performance.now();
		const stream = routerStream(
			makePlaceholderModel("acme", "high"),
			{ messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
			{ sessionId: "main-1" },
		);
		const finalMsg = await stream.result();
		const elapsed = performance.now() - t0;

		expect(finalMsg.stopReason).toBe("stop");
		expect(finalMsg.content[0]).toEqual({ type: "text", text: "served-by:gpt-6.2-astra" });
		expect(elapsed).toBeLessThan(260);
		await engine.waitForAllProbes();
		store.close();
	});

	test("strictly forbids cross-pool downgrade: high errors when all high models fail even if low models pass", async () => {
		const store = createTempStore();
		const pools = parseModelsYamlForPoolRouter(baseYaml).pools;

		const engine = new PoolRouterEngine({
			pools,
			store,
			fetchRanks: async () => testRanks,
			discoverModels: async () => testDiscovered,
			streamFn: (model, context) => {
				const isProbe = (context.tools ?? []).some((t) => t.name === "ping");
				const stream = createAssistantMessageEventStream();
				if (isProbe && model.id === "glm-4.7-flash") {
					queueMicrotask(() => {
						const msg = makeToolCallMessage(model);
						stream.push({
							type: "toolcall_end",
							contentIndex: 0,
							toolCall: { type: "toolCall", id: "call_ping", name: "ping", arguments: {} },
							partial: msg,
						});
						stream.push({ type: "done", reason: "toolUse", message: msg });
						stream.end(msg);
					});
					return stream;
				}
				if (isProbe) {
					queueMicrotask(() => {
						const err = makeAssistant(model, "", "error");
						err.errorMessage = "upstream dead";
						stream.push({ type: "error", reason: "error", error: err });
						stream.end(err);
					});
					return stream;
				}
				queueMicrotask(() => {
					const msg = makeAssistant(model, `served-by:${model.id}`);
					stream.push({ type: "done", reason: "stop", message: msg });
					stream.end(msg);
				});
				return stream;
			},
		});

		engine.startStartupProbes();
		const routerStream = createPoolStreamSimple(engine);

		const highResult = await routerStream(
			makePlaceholderModel("acme", "high"),
			{ messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
			{},
		).result();
		expect(highResult.stopReason).toBe("error");
		expect(highResult.errorMessage).toContain("acme/high");

		const lowResult = await routerStream(
			makePlaceholderModel("acme", "low"),
			{ messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
			{},
		).result();
		expect(lowResult.stopReason).toBe("stop");
		expect(lowResult.content[0]).toEqual({ type: "text", text: "served-by:glm-4.7-flash" });

		store.close();
	});

	test("fails over within same pool on pre-content error, applies effort overrides, auto-blacklists, and shares probes with subagent", async () => {
		const store = createTempStore();
		const pools = parseModelsYamlForPoolRouter(baseYaml).pools;
		let probeCalls = 0;
		let astraAttempts = 0;
		let capturedGrokOptions: SimpleStreamOptions | undefined;

		const engine = new PoolRouterEngine({
			pools,
			store,
			fetchRanks: async () => testRanks,
			discoverModels: async () => testDiscovered,
			streamFn: (model, context, options) => {
				const isProbe = (context.tools ?? []).some((t) => t.name === "ping");
				const stream = createAssistantMessageEventStream();
				if (isProbe) {
					probeCalls++;
					queueMicrotask(() => {
						const msg = makeToolCallMessage(model);
						stream.push({
							type: "toolcall_end",
							contentIndex: 0,
							toolCall: { type: "toolCall", id: "call_ping", name: "ping", arguments: {} },
							partial: msg,
						});
						stream.push({ type: "done", reason: "toolUse", message: msg });
						stream.end(msg);
					});
					return stream;
				}
				if (model.id === "gpt-6.2-astra") {
					astraAttempts++;
					queueMicrotask(() => {
						const err = makeAssistant(model, "", "error");
						err.errorMessage = "HTTP 502";
						stream.push({ type: "error", reason: "error", error: err });
						stream.end(err);
					});
					return stream;
				}
				if (model.id === "grok-4.7") {
					capturedGrokOptions = options;
				}
				queueMicrotask(() => {
					const msg = makeAssistant(model, `served-by:${model.id}`);
					stream.push({ type: "start", partial: msg });
					stream.push({ type: "text_delta", contentIndex: 0, delta: `served-by:${model.id}`, partial: msg });
					stream.push({ type: "done", reason: "stop", message: msg });
					stream.end(msg);
				});
				return stream;
			},
		});

		engine.startStartupProbes();
		engine.startStartupProbes();
		await engine.waitForAllProbes();
		expect(probeCalls).toBe(3);

		const routerStream = createPoolStreamSimple(engine);
		const events: AssistantMessageEvent[] = [];
		const s1 = routerStream(
			makePlaceholderModel("acme", "high"),
			{ messages: [{ role: "user", content: "first", timestamp: Date.now() }] },
			{ sessionId: "main-session", reasoning: toPiEffort("high") },
		);
		for await (const ev of s1) events.push(ev);
		const r1 = await s1.result();
		expect(r1.stopReason).toBe("stop");
		expect(r1.content[0]).toEqual({ type: "text", text: "served-by:grok-4.7" });
		expect(capturedGrokOptions?.reasoning).toBe(toPiEffort("medium"));
		expect(astraAttempts).toBe(1);

		const s2 = routerStream(
			makePlaceholderModel("acme", "high"),
			{ messages: [{ role: "user", content: "subagent call", timestamp: Date.now() }] },
			{ sessionId: "subagent-1" },
		);
		const r2 = await s2.result();
		expect(r2.content[0]).toEqual({ type: "text", text: "served-by:grok-4.7" });
		expect(astraAttempts).toBe(2);
		expect(store.getBlacklistState("acme", "gpt-6.2-astra").kind).toBe("blocked");
		expect(probeCalls).toBe(3);

		store.close();
	});
});
