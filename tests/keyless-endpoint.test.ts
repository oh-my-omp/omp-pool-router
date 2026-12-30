import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { POOL_ROUTER_API } from "../index.ts";
import { parseModelsYamlForPoolRouter } from "../src/config.ts";
import { PoolRouterEngine } from "../src/router.ts";
import { PoolStateStore } from "../src/state-store.ts";
import { createPoolStreamSimple } from "../src/stream.ts";

const MODEL_ID = "local-model";
const REPLY = "served by the local endpoint";

interface EndpointRequest {
	readonly kind: "discovery" | "probe" | "chat";
	readonly authorization: string | null;
}

const cleanups: (() => void)[] = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function sse(delta: Readonly<Record<string, unknown>>, finishReason: "stop" | "tool_calls"): Response {
	const chunk = (choice: Readonly<Record<string, unknown>>): string =>
		`data: ${JSON.stringify({ id: "chat", object: "chat.completion.chunk", created: 0, model: MODEL_ID, choices: [{ index: 0, ...choice }] })}\n\n`;
	const body = `${chunk({ delta, finish_reason: null })}${chunk({ delta: {}, finish_reason: finishReason })}data: [DONE]\n\n`;
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function startEndpoint(requests: EndpointRequest[]): string {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async (request) => {
			const authorization = request.headers.get("authorization");
			if (request.method === "GET") {
				requests.push({ kind: "discovery", authorization });
				return Response.json({ data: [{ id: MODEL_ID }] });
			}
			if ((await request.text()).includes('"ping"')) {
				requests.push({ kind: "probe", authorization });
				const call = { index: 0, id: "call_ping", type: "function", function: { name: "ping", arguments: "{}" } };
				return sse({ role: "assistant", tool_calls: [call] }, "tool_calls");
			}
			requests.push({ kind: "chat", authorization });
			return sse({ role: "assistant", content: REPLY }, "stop");
		},
	});
	cleanups.push(() => void server.stop(true));
	return `http://127.0.0.1:${server.port}/v1`;
}

function createEngine(baseUrl: string, credentials: Readonly<Record<string, unknown>>): PoolRouterEngine {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pool-router-keyless-"));
	cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
	const store = new PoolStateStore(path.join(dir, "state.db"));
	cleanups.push(() => store.close());
	const source = {
		baseUrl,
		api: "openai-completions",
		...credentials,
		discovery: { type: "proxy" },
		poolRouter: { provider: "local", pools: { everything: { members: "all" } } },
	};
	const { pools } = parseModelsYamlForPoolRouter(JSON.stringify({ providers: { "local-source": source } }));
	return new PoolRouterEngine({ pools, store, modelCatalog: () => [], env: {} });
}

const placeholder: Model<Api> = {
	id: "everything",
	name: "local/everything",
	api: POOL_ROUTER_API,
	provider: "local",
	baseUrl: "http://127.0.0.1/v1",
	reasoning: true,
	input: ["text"],
	supportsTools: true,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 16384,
	compat: undefined,
	identity: { class: "unknown", family: "", revision: "" },
};

async function probeStatus(engine: PoolRouterEngine): Promise<string | undefined> {
	await engine.reprobeAll();
	return engine.getSnapshots()[0]?.probeResults["tool-call"].get(MODEL_ID)?.status;
}

async function chat(engine: PoolRouterEngine) {
	return createPoolStreamSimple(engine)(placeholder, {
		messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
	}).result();
}

describe("pool sources on a real HTTP endpoint", () => {
	test("probes an auth: none source without an Authorization header", async () => {
		const requests: EndpointRequest[] = [];
		const engine = createEngine(startEndpoint(requests), { auth: "none" });

		expect(await probeStatus(engine)).toBe("pass");
		expect(requests).toEqual([
			{ kind: "discovery", authorization: null },
			{ kind: "probe", authorization: null },
		]);
	});

	test("routes a chat turn through an auth: none source without an Authorization header", async () => {
		const requests: EndpointRequest[] = [];
		const engine = createEngine(startEndpoint(requests), { auth: "none", authHeader: true });

		const result = await chat(engine);

		expect(result.content).toEqual([expect.objectContaining({ type: "text", text: REPLY })]);
		expect(requests.filter((request) => request.kind === "chat")).toEqual([{ kind: "chat", authorization: null }]);
	});

	test.each([{ authHeader: false }, { authHeader: true }])("keeps sending the configured apiKey with %p", async ({ authHeader }) => {
		const requests: EndpointRequest[] = [];
		const engine = createEngine(startEndpoint(requests), { apiKey: "sk-local", authHeader });

		expect(await probeStatus(engine)).toBe("pass");
		const result = await chat(engine);

		expect(result.content).toEqual([expect.objectContaining({ type: "text", text: REPLY })]);
		expect(requests).toEqual([
			{ kind: "discovery", authorization: "Bearer sk-local" },
			{ kind: "probe", authorization: "Bearer sk-local" },
			{ kind: "chat", authorization: "Bearer sk-local" },
		]);
	});
});
