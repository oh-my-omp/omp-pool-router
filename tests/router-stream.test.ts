import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Api, type AssistantMessage, createAssistantMessageEventStream, type Model, type SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { POOL_ROUTER_API } from "../index.ts";
import { parseModelsYamlForPoolRouter } from "../src/config.ts";
import { PoolRouterEngine } from "../src/router.ts";
import { PoolStateStore } from "../src/state-store.ts";
import { createPoolStreamSimple } from "../src/stream.ts";
import { type DiscoveredModelHint, toPiEffort } from "../src/types.ts";
import { catalogRow } from "./catalog-rows.ts";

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

const testCatalog = [
	catalogRow("gpt-6.2-astra", { int: 60.29 }),
	catalogRow("grok-4.7", { int: 35.18 }),
	catalogRow("glm-4.7-flash", { int: 20 }),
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
		api: POOL_ROUTER_API,
		provider,
		baseUrl: "https://pool.acme.example/v1",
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

describe("PoolRouterEngine + createPoolStreamSimple", () => {
	test("strictly forbids cross-pool downgrade: high errors when all high models fail even if low models pass", async () => {
		const store = createTempStore();
		const pools = parseModelsYamlForPoolRouter(baseYaml).pools;

		const engine = new PoolRouterEngine({
			pools,
			store,
			modelCatalog: () => testCatalog,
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

	test("routes past a pre-content failure and applies the next model's effort override over the caller's effort", async () => {
		const store = createTempStore();
		const pools = parseModelsYamlForPoolRouter(baseYaml).pools;
		let capturedGrokOptions: SimpleStreamOptions | undefined;

		const engine = new PoolRouterEngine({
			pools,
			store,
			modelCatalog: () => testCatalog,
			discoverModels: async () => testDiscovered,
			streamFn: (model, context, options) => {
				const isProbe = (context.tools ?? []).some((t) => t.name === "ping");
				const stream = createAssistantMessageEventStream();
				if (isProbe) {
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
		await engine.waitForAllProbes();

		const result = await createPoolStreamSimple(engine)(
			makePlaceholderModel("acme", "high"),
			{ messages: [{ role: "user", content: "first", timestamp: Date.now() }] },
			{ sessionId: "main-session", reasoning: toPiEffort("high") },
		).result();
		expect(result.content[0]).toEqual({ type: "text", text: "served-by:grok-4.7" });
		expect(capturedGrokOptions?.reasoning).toBe(toPiEffort("medium"));

		store.close();
	});
});

describe("text-probed pool routing", () => {
	test("routes to a text-only model that fails the tool-call probe", async () => {
		const store = createTempStore();
		const pool = parseModelsYamlForPoolRouter(
			`${baseYaml.replace("      probe:", "        anything: { members: all, probe: text }\n      probe:")}`,
		).pools[0]!;
		const engine = new PoolRouterEngine({
			pools: [pool],
			store,
			modelCatalog: () => testCatalog,
			discoverModels: async () => [{ id: "text-only" }],
			streamFn: (model, context) => {
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					if (context.tools?.length) {
						const error = { ...makeAssistant(model, "", "error"), errorMessage: "tool use is not supported" };
						stream.push({ type: "error", reason: "error", error });
						stream.end(error);
						return;
					}
					const message = makeAssistant(model, "你好");
					stream.push({ type: "done", reason: "stop", message });
					stream.end(message);
				});
				return stream;
			},
		});

		const result = await createPoolStreamSimple(engine)(makePlaceholderModel("acme", "anything"), {
			messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
		}).result();

		expect(result.model).toBe("text-only");
		expect(result.content).toEqual([{ type: "text", text: "你好" }]);
		store.close();
	});

	test("lifts a ban when the model passes any of its probes", async () => {
		const store = createTempStore();
		const pool = parseModelsYamlForPoolRouter(
			baseYaml.replace("      probe:", "        anything: { members: all, probe: text }\n        tools: { members: all }\n      probe:"),
		).pools[0]!;
		store.recordRequestResult(
			"acme",
			"text-only",
			{ ok: false, error: "boom", durationMs: 1, at: Date.now() - 7 * 3_600_000 },
			{ ...pool.blacklist, consecutiveFailures: 1 },
		);
		expect(store.getBlacklistState("acme", "text-only").kind).toBe("half-open");
		const engine = new PoolRouterEngine({
			pools: [pool],
			store,
			modelCatalog: () => testCatalog,
			discoverModels: async () => [{ id: "text-only" }],
			streamFn: (model, context) => {
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					if (context.tools?.length) {
						const error = { ...makeAssistant(model, "", "error"), errorMessage: "tool use is not supported" };
						stream.push({ type: "error", reason: "error", error });
						stream.end(error);
						return;
					}
					const message = makeAssistant(model, "ok");
					setTimeout(() => {
						stream.push({ type: "done", reason: "stop", message });
						stream.end(message);
					}, 5);
				});
				return stream;
			},
		});

		engine.startStartupProbes();
		await engine.waitForAllProbes();

		expect(store.getBlacklistState("acme", "text-only", Date.now()).kind).toBe("active");
		store.close();
	});
});
