import { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import type { ExtensionFactory, ProviderConfig } from "@oh-my-pi/pi-coding-agent";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { createPoolRouterExtension, POOL_ROUTER_API, type PoolRouterExtensionOverrides, resetProcessRuntimeForTests } from "../index.ts";
import { fetchArtificialAnalysisRanks } from "../src/ranking.ts";

type ProbeReply = { readonly kind: "tool-call"; readonly delayMs: number } | { readonly kind: "hang" };
type ChatReply = { readonly kind: "text" } | { readonly kind: "reject"; readonly status: number };
type Behaviour = { readonly probe: ProbeReply; readonly chat: ChatReply };
type Outcome = "tool-call" | "text" | "rejected" | "aborted";
type Tier = "high" | "low";

type WireCall = {
	readonly seq: number;
	readonly kind: "probe" | "chat";
	readonly model: string;
	readonly label: string;
	readonly startedAt: number;
	readonly endedAt: number;
	readonly wallStart: number;
	readonly wallEnd: number;
	readonly outcome: Outcome;
};

type CompletionRequest = { readonly model: string; readonly probe: boolean; readonly label: string };

type BanState =
	| { readonly kind: "active"; readonly failures: number }
	| { readonly kind: "blocked"; readonly strikes: number; readonly until: number }
	| { readonly kind: "half-open"; readonly strikes: number };

type BlacklistPolicy = { readonly consecutiveFailures: number; readonly cooldownHours: readonly number[] };

type Session = { readonly stream: NonNullable<ProviderConfig["streamSimple"]> };

type Rig = {
	readonly upstream: ScriptedUpstream;
	readonly dir: string;
	readonly stateDir: string;
	readonly factory: ExtensionFactory;
};

const HOUR_MS = 3_600_000;
const PROBE_TIMEOUT_MS = 500;
const FAST_TRACK_MS = 200;
const FAST_PROBE: ProbeReply = { kind: "tool-call", delayMs: 15 };
const SLOW_PROBE: ProbeReply = { kind: "tool-call", delayMs: 250 };
const HUNG_PROBE: ProbeReply = { kind: "hang" };
const HEALTHY: Behaviour = { probe: FAST_PROBE, chat: { kind: "text" } };
const REJECTING: ChatReply = { kind: "reject", status: 422 };
const POLICY: BlacklistPolicy = { consecutiveFailures: 2, cooldownHours: [6, 24] };
const PROBED_MODELS = ["astra", "lyra", "nova", "orion", "vega"];
const SLOW_MODELS: Readonly<Record<string, true>> = { orion: true, vega: true, nova: true };
const LEADERBOARD = [
	{ slug: "astra", name: "Astra", intelligence_index: 90 },
	{ slug: "orion", name: "Orion", intelligence_index: 85 },
	{ slug: "vega", name: "Vega", intelligence_index: 40 },
	{ slug: "nova", name: "Nova", intelligence_index: 35 },
	{ slug: "lyra", name: "Lyra", intelligence_index: 20 },
];
const DISCOVERED = [...LEADERBOARD.map(({ slug }) => slug), "whisper"];
const ACTIVE: BanState = { kind: "active", failures: 0 };
const UNREADABLE_REQUEST: CompletionRequest = { model: "", probe: false, label: "" };

class InvariantViolation extends Error {
	constructor(invariant: string, call: WireCall, detail: string) {
		super(`${invariant}: request #${call.seq} ${call.kind} ${call.model}: ${detail}`);
		this.name = "InvariantViolation";
	}
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (typeof part === "object" && part !== null && "text" in part && typeof part.text === "string" ? part.text : ""))
		.join("");
}

function parseCompletionRequest(raw: unknown): CompletionRequest {
	if (typeof raw !== "object" || raw === null || !("model" in raw) || typeof raw.model !== "string") return UNREADABLE_REQUEST;
	const tools = "tools" in raw && Array.isArray(raw.tools) ? raw.tools : [];
	const probe = tools.some(
		(tool) =>
			typeof tool === "object" &&
			tool !== null &&
			"function" in tool &&
			typeof tool.function === "object" &&
			tool.function !== null &&
			"name" in tool.function &&
			tool.function.name === "ping",
	);
	const messages = "messages" in raw && Array.isArray(raw.messages) ? raw.messages : [];
	const lastUser = messages
		.filter((message) => typeof message === "object" && message !== null && "role" in message && message.role === "user")
		.at(-1);
	const label = typeof lastUser === "object" && lastUser !== null && "content" in lastUser ? textOf(lastUser.content) : "";
	return { model: raw.model, probe, label: probe ? "probe" : label };
}

function sse(model: string, chunks: readonly Record<string, unknown>[]): Response {
	const frames = chunks.map(
		(chunk) => `data: ${JSON.stringify({ id: "trace", object: "chat.completion.chunk", created: 0, model, ...chunk })}\n\n`,
	);
	return new Response(`${frames.join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}

function toolCallReply(model: string): Response {
	return sse(model, [
		{
			choices: [
				{
					index: 0,
					delta: {
						role: "assistant",
						tool_calls: [{ index: 0, id: "call_ping", type: "function", function: { name: "ping", arguments: "{}" } }],
					},
					finish_reason: null,
				},
			],
		},
		{ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } },
	]);
}

function textReply(model: string): Response {
	return sse(model, [
		{ choices: [{ index: 0, delta: { role: "assistant", content: `served-by:${model}` }, finish_reason: null }] },
		{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } },
	]);
}

function aborted(signal: AbortSignal): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	if (signal.aborted) resolve();
	else signal.addEventListener("abort", () => resolve(), { once: true });
	return promise;
}

class ScriptedUpstream {
	readonly behaviours = new Map<string, Behaviour>();
	readonly #calls: WireCall[] = [];
	readonly #waiters: Array<{ readonly matches: (call: WireCall) => boolean; readonly resolve: (call: WireCall) => void }> = [];
	readonly #drainWaiters: Array<() => void> = [];
	readonly #server: Bun.Server<undefined>;
	#seq = 0;
	#inflight = 0;
	discoveryRequests = 0;
	leaderboardRequests = 0;

	constructor() {
		this.#server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => this.#handle(request) });
	}

	get origin(): string {
		return `http://127.0.0.1:${this.#server.port}`;
	}

	readonly leaderboardFetch: typeof fetch = Object.assign(
		(input: string | URL | Request, init?: RequestInit) =>
			fetch(new URL(new URL(input instanceof Request ? input.url : input).pathname, this.origin), init),
		{ preconnect: fetch.preconnect },
	);

	trace(): WireCall[] {
		return [...this.#calls].sort((a, b) => a.seq - b.seq);
	}

	completed(matches: (call: WireCall) => boolean): Promise<WireCall> {
		const done = this.#calls.find(matches);
		if (done !== undefined) return Promise.resolve(done);
		const { promise, resolve } = Promise.withResolvers<WireCall>();
		this.#waiters.push({ matches, resolve });
		return promise;
	}

	probed(model: string): Promise<WireCall> {
		return this.completed((call) => call.kind === "probe" && call.model === model);
	}

	drained(): Promise<void> {
		if (this.#inflight === 0) return Promise.resolve();
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#drainWaiters.push(resolve);
		return promise;
	}

	stop(): void {
		this.#server.stop(true);
	}

	async #handle(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (request.method === "GET" && url.pathname === "/v1/models") {
			this.discoveryRequests++;
			return Response.json({ data: DISCOVERED.map((id) => ({ id })) });
		}
		if (request.method === "GET" && url.pathname === "/api/v2/language/models") {
			this.leaderboardRequests++;
			return Response.json({ data: LEADERBOARD });
		}
		if (request.method === "POST" && url.pathname === "/v1/chat/completions") return this.#complete(request);
		return new Response("not found", { status: 404 });
	}

	async #complete(request: Request): Promise<Response> {
		const seq = ++this.#seq;
		const startedAt = performance.now();
		const wallStart = Date.now();
		this.#inflight++;
		const body = parseCompletionRequest(await request.json());
		const behaviour = this.behaviours.get(body.model) ?? HEALTHY;
		const kind = body.probe ? "probe" : "chat";
		let outcome: Outcome;
		let response: Response;
		if (body.probe && behaviour.probe.kind === "hang") {
			await aborted(request.signal);
			outcome = "aborted";
			response = new Response(null, { status: 499 });
		} else if (body.probe && behaviour.probe.kind === "tool-call") {
			await Bun.sleep(behaviour.probe.delayMs);
			outcome = "tool-call";
			response = toolCallReply(body.model);
		} else if (behaviour.chat.kind === "reject") {
			outcome = "rejected";
			response = Response.json({ error: { message: `scripted ${behaviour.chat.status}` } }, { status: behaviour.chat.status });
		} else {
			outcome = "text";
			response = textReply(body.model);
		}
		this.#record({
			seq,
			kind,
			model: body.model,
			label: body.label,
			startedAt,
			endedAt: performance.now(),
			wallStart,
			wallEnd: Date.now(),
			outcome,
		});
		return response;
	}

	#record(call: WireCall): void {
		this.#calls.push(call);
		this.#inflight--;
		for (const waiter of this.#waiters.splice(0)) {
			if (waiter.matches(call)) waiter.resolve(call);
			else this.#waiters.push(waiter);
		}
		if (this.#inflight === 0) for (const resolve of this.#drainWaiters.splice(0)) resolve();
	}
}

function assertProbedOnce(trace: readonly WireCall[]): void {
	const first = new Map<string, WireCall>();
	for (const call of [...trace].sort((a, b) => a.seq - b.seq)) {
		if (call.kind !== "probe") continue;
		const earlier = first.get(call.model);
		if (earlier !== undefined) throw new InvariantViolation("probe-once", call, `already probed by request #${earlier.seq}`);
		first.set(call.model, call);
	}
}

function assertFastTrackDidNotWait(trace: readonly WireCall[], slow: Readonly<Record<string, true>>): void {
	const [firstChat] = trace.filter((call) => call.kind === "chat").sort((a, b) => a.startedAt - b.startedAt);
	if (firstChat === undefined) throw new Error("fast-track oracle needs a chat request in the trace");
	const [waitedFor] = trace
		.filter((call) => call.kind === "probe" && slow[call.model] === true && call.endedAt <= firstChat.startedAt)
		.sort((a, b) => a.endedAt - b.endedAt);
	if (waitedFor !== undefined) {
		throw new InvariantViolation("fast-track", firstChat, `started after slow probe #${waitedFor.seq} (${waitedFor.model}) ended`);
	}
}

function banAt(state: BanState, wall: number): BanState {
	return state.kind === "blocked" && wall >= state.until ? { kind: "half-open", strikes: state.strikes } : state;
}

function block(policy: BlacklistPolicy, strikes: number, wall: number): BanState {
	const hours = policy.cooldownHours[Math.min(strikes, policy.cooldownHours.length) - 1] ?? 0;
	return { kind: "blocked", strikes, until: wall + hours * HOUR_MS };
}

function settle(policy: BlacklistPolicy, state: BanState, call: WireCall): BanState {
	const current = banAt(state, call.wallEnd);
	switch (call.outcome) {
		case "text":
			return ACTIVE;
		case "tool-call":
			return current.kind === "half-open" ? ACTIVE : current;
		case "rejected":
		case "aborted": {
			if (current.kind === "half-open") return block(policy, current.strikes + 1, call.wallEnd);
			if (call.kind === "probe" || call.outcome === "aborted" || current.kind === "blocked") return current;
			const failures = current.failures + 1;
			return failures >= policy.consecutiveFailures ? block(policy, 1, call.wallEnd) : { kind: "active", failures };
		}
	}
}

function assertBlacklistIsolation(trace: readonly WireCall[], policy: BlacklistPolicy): void {
	const byEnd = [...trace].sort((a, b) => a.endedAt - b.endedAt);
	const states = new Map<string, BanState>();
	let settled = 0;
	for (const call of [...trace].sort((a, b) => a.startedAt - b.startedAt)) {
		for (let done = byEnd[settled]; done !== undefined && done.endedAt <= call.startedAt; done = byEnd[++settled]) {
			states.set(done.model, settle(policy, states.get(done.model) ?? ACTIVE, done));
		}
		const state = banAt(states.get(call.model) ?? ACTIVE, call.wallStart);
		if (state.kind === "blocked") {
			throw new InvariantViolation(
				"blacklist-isolation",
				call,
				`sent while blacklisted (strike ${state.strikes}) until ${new Date(state.until).toISOString()}`,
			);
		}
	}
}

type Real = { readonly kind: "real" };
type StandIn<T> = { readonly kind: "stand-in"; readonly stand: T; readonly drift: readonly string[]; readonly backstop: string };
type TraceBoundaries = {
	readonly [Port in keyof PoolRouterExtensionOverrides]-?:
		| Real
		| StandIn<(upstream: ScriptedUpstream) => NonNullable<PoolRouterExtensionOverrides[Port]>>;
} & {
	readonly provider: StandIn<() => ScriptedUpstream>;
	readonly host: StandIn<{ readonly activate: typeof activate; readonly ask: typeof ask }>;
	readonly clock: StandIn<typeof setSystemTime>;
};

const TRACE_BOUNDARIES = {
	modelsPath: { kind: "real" },
	stateDir: { kind: "real" },
	env: { kind: "real" },
	streamFn: { kind: "real" },
	discoverModels: { kind: "real" },
	fetchRanks: {
		kind: "stand-in",
		stand: (upstream) => (config) => fetchArtificialAnalysisRanks(config, { fetchImpl: upstream.leaderboardFetch }),
		drift: [
			"the Artificial Analysis v2 API itself: its response schema, x-api-key authentication, quota and rate limits",
			"the HTML leaderboard fallback, which runs only when no API key is set or the API returns no models",
			"how real leaderboard slugs line up with the model ids a real pool provider lists",
		],
		backstop:
			"tests/ranking.test.ts parses captured API and HTML payload shapes; `/pool-router refresh-ranks` against artificialanalysis.ai in a real omp session before a release",
	},
	provider: {
		kind: "stand-in",
		stand: () => new ScriptedUpstream(),
		drift: [
			"real provider failures: 429 with Retry-After, 401, 5xx and dropped connections; the trace scripts only an HTTP 422 and a probe that hangs until aborted",
			"an error after content has streamed, which the router forwards without trying the next model; every scripted failure comes before the first chunk",
			"how a real model answers the ping probe: text instead of the tool call, malformed arguments, reasoning chunks, a slow first token",
			"the openai-responses and anthropic-messages wires that modelRules and supported_endpoints route models to; every traced model speaks openai-completions",
			"the provider's model list beyond a flat data array: pagination, the models envelope, per-model api and supported_endpoints",
		],
		backstop:
			"no automated suite reaches a real pool provider; route a real omp session through a configured pool (omp-maintenance e2e) before a release",
	},
	host: {
		kind: "stand-in",
		stand: { activate, ask },
		drift: [
			"how AgentSession turns the queued provider registration into models and calls streamSimple: the trace calls it with a hand-built placeholder model and no sessionId, reasoning, signal or images, so sticky routing, the caller's effort and image filtering are not traced",
			"session_start, session_switch, agent_start and turn_start never fire, so the plugin-settings modelsPath and the status line are not traced",
			"how omp starts a subagent: the trace loads the factory a second time in the same module instance, which is what lets the module-level runtime be shared",
		],
		backstop:
			"tests/host-internals.test.ts loads the extension through the real host loader and probes the host members it calls; a real omp session with a subagent on a pool placeholder model (omp-maintenance e2e) before a release",
	},
	clock: {
		kind: "stand-in",
		stand: setSystemTime,
		drift: [
			"real elapsed time: the cooldown lapses by moving Date.now seven hours inside one process, never across an omp restart that reopens state.db or a machine that slept",
		],
		backstop: "tests/state-store.test.ts derives expiry, half-open and escalation from explicit timestamps",
	},
} satisfies TraceBoundaries;

const upstreams: ScriptedUpstream[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(upstreams.map((upstream) => upstream.drained()));
	TRACE_BOUNDARIES.clock.stand();
	resetProcessRuntimeForTests();
	for (const upstream of upstreams.splice(0)) upstream.stop();
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function createRig(behaviours: Readonly<Record<string, Behaviour>>, fastTrackMs = FAST_TRACK_MS): Rig {
	const upstream = TRACE_BOUNDARIES.provider.stand();
	upstreams.push(upstream);
	for (const [model, behaviour] of Object.entries(behaviours)) upstream.behaviours.set(model, behaviour);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pool-router-trace-"));
	tempDirs.push(dir);
	const modelsPath = path.join(dir, "models.yml");
	const stateDir = path.join(dir, "state");
	fs.writeFileSync(
		modelsPath,
		`
providers:
  trace-pool:
    baseUrl: ${upstream.origin}/v1
    api: openai-completions
    apiKey: sk-trace
    discovery:
      type: proxy
    poolRouter:
      provider: trace
      ranking:
        apiKey: aa-trace
      pools:
        high:
          id: high
          minScore: 30
          include: [astra]
          fastTrack:
            topN: 1
            maxLatencyMs: ${fastTrackMs}
        low:
          id: low
          minScore: 10
          include: [astra]
          fastTrack:
            topN: 1
            maxLatencyMs: ${fastTrackMs}
      probe:
        timeoutMs: ${PROBE_TIMEOUT_MS}
      blacklist:
        consecutiveFailures: ${POLICY.consecutiveFailures}
        minSamples: 100
        cooldownHours: [${POLICY.cooldownHours.join(", ")}]
`,
	);
	const factory = createPoolRouterExtension({
		modelsPath,
		stateDir,
		fetchRanks: TRACE_BOUNDARIES.fetchRanks.stand(upstream),
	});
	return { upstream, dir, stateDir, factory };
}

async function activate(rig: Rig, name: string): Promise<Session> {
	const runtime = new ExtensionRuntime();
	await loadExtensionFromFactory(rig.factory, rig.dir, new EventBus(), runtime, name);
	const stream = runtime.pendingProviderRegistrations.find((registration) => registration.name === "trace")?.config.streamSimple;
	if (stream === undefined) throw new Error(`${name}: the trace pool provider was not registered`);
	return { stream };
}

function placeholder(tier: Tier): Model<Api> {
	return {
		id: tier,
		name: `trace/${tier}`,
		api: POOL_ROUTER_API,
		provider: "trace",
		baseUrl: "http://pool-router.invalid",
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

async function ask(session: Session, tier: Tier, label: string): Promise<string> {
	const reply: AssistantMessage = await session
		.stream(placeholder(tier), { messages: [{ role: "user", content: label, timestamp: Date.now() }] })
		.result();
	const [first] = reply.content;
	return first?.type === "text" ? first.text : `${reply.stopReason}: ${reply.errorMessage ?? ""}`;
}

function callsFor(trace: readonly WireCall[], label: string): string[] {
	return trace.filter((call) => call.kind === "chat" && call.label === label).map((call) => `${call.model}:${call.outcome}`);
}

async function startupScenario(fastTrackMs = FAST_TRACK_MS): Promise<{ readonly trace: WireCall[]; readonly reply: string }> {
	const rig = createRig(
		{
			orion: { probe: SLOW_PROBE, chat: { kind: "text" } },
			vega: { probe: SLOW_PROBE, chat: { kind: "text" } },
			nova: { probe: HUNG_PROBE, chat: { kind: "text" } },
		},
		fastTrackMs,
	);
	const main = await activate(rig, "main");
	const reply = await ask(main, "high", "first");
	await rig.upstream.probed("nova");
	return { trace: rig.upstream.trace(), reply };
}

async function blacklistScenario(
	corruptState?: (stateDir: string) => void,
): Promise<{ readonly trace: WireCall[]; readonly replies: readonly string[] }> {
	const rig = createRig({ astra: { probe: FAST_PROBE, chat: REJECTING }, orion: { probe: FAST_PROBE, chat: REJECTING } });
	const main = await activate(rig, "main");
	const sub = await activate(rig, "sub");
	await Promise.all(PROBED_MODELS.map((model) => rig.upstream.probed(model)));
	const replies = [await ask(main, "high", "c1"), await ask(main, "high", "c2")];
	corruptState?.(rig.stateDir);
	replies.push(await ask(sub, "high", "c3"));
	rig.upstream.behaviours.set("astra", HEALTHY);
	rig.upstream.behaviours.set("orion", HEALTHY);
	TRACE_BOUNDARIES.clock.stand(new Date(Date.now() + 7 * HOUR_MS));
	replies.push(await ask(sub, "high", "c4"));
	return { trace: rig.upstream.trace(), replies };
}

async function sharedSessionScenario(rebuildRuntimeForSub: boolean) {
	const rig = createRig({});
	const main = await activate(rig, "main");
	await Promise.all(PROBED_MODELS.map((model) => rig.upstream.probed(model)));
	if (rebuildRuntimeForSub) resetProcessRuntimeForTests();
	const sub = await activate(rig, "sub");
	const replies = await Promise.all([ask(sub, "high", "sub-high"), ask(sub, "low", "sub-low")]);
	return { rig, main, sub, replies, trace: rig.upstream.trace() };
}

describe("router over a real local HTTP upstream", () => {
	test("startup probes run concurrently and the first request rides the fast-track winner past slow and hung models", async () => {
		const { trace, reply } = await startupScenario();

		expect(reply).toBe("served-by:astra");
		const probes = trace.filter((call) => call.kind === "probe");
		expect(probes.map((call) => call.model).sort()).toEqual(PROBED_MODELS);
		expect(Math.max(...probes.map((call) => call.startedAt))).toBeLessThan(Math.min(...probes.map((call) => call.endedAt)));
		expect(callsFor(trace, "first")).toEqual(["astra:text"]);
		assertFastTrackDidNotWait(trace, SLOW_MODELS);
		assertProbedOnce(trace);
	});

	test("a hung probe times out of the pool and a pre-content upstream error retries the next model of the same pool", async () => {
		const rig = createRig({ astra: { probe: FAST_PROBE, chat: REJECTING }, nova: { probe: HUNG_PROBE, chat: { kind: "text" } } });
		const main = await activate(rig, "main");
		const hung = await rig.upstream.probed("nova");

		expect(await ask(main, "high", "retry")).toBe("served-by:orion");
		const trace = rig.upstream.trace();
		expect(hung.outcome).toBe("aborted");
		expect(hung.endedAt - hung.startedAt).toBeGreaterThanOrEqual(PROBE_TIMEOUT_MS * 0.9);
		expect(callsFor(trace, "retry")).toEqual(["astra:rejected", "orion:text"]);
		expect(trace.filter((call) => call.kind === "chat" && (call.model === "nova" || call.model === "lyra"))).toEqual([]);
		assertProbedOnce(trace);
		assertBlacklistIsolation(trace, POLICY);
	});

	test("consecutive upstream failures blacklist a model for every session until its cooldown lapses", async () => {
		const { trace, replies } = await blacklistScenario();

		expect(replies).toEqual(["served-by:vega", "served-by:vega", "served-by:vega", "served-by:astra"]);
		expect(callsFor(trace, "c1")).toEqual(["astra:rejected", "orion:rejected", "vega:text"]);
		expect(callsFor(trace, "c2")).toEqual(["astra:rejected", "orion:rejected", "vega:text"]);
		expect(callsFor(trace, "c3")).toEqual(["vega:text"]);
		expect(callsFor(trace, "c4")).toEqual(["astra:text"]);
		assertBlacklistIsolation(trace, POLICY);
		assertProbedOnce(trace);
	});

	test("a subagent activation shares the main session's router: one stream, one discovery, one probe per model", async () => {
		const { rig, main, sub, replies, trace } = await sharedSessionScenario(false);

		expect(sub.stream).toBe(main.stream);
		expect(replies).toEqual(["served-by:astra", "served-by:astra"]);
		expect(rig.upstream.discoveryRequests).toBe(1);
		expect(rig.upstream.leaderboardRequests).toBe(1);
		assertProbedOnce(trace);
	});
});

describe("oracles report a broken invariant at the violating request", () => {
	test("probe-once: a replayed probe in the trace is named with the request it repeats", async () => {
		const { trace } = await sharedSessionScenario(false);
		const original = trace.find((call) => call.kind === "probe" && call.model === "orion");
		if (original === undefined) throw new Error("orion was never probed");
		const replay = { ...original, seq: Math.max(...trace.map((call) => call.seq)) + 1 };

		expect(() => assertProbedOnce([...trace, replay])).toThrow(
			`probe-once: request #${replay.seq} probe orion: already probed by request #${original.seq}`,
		);
	});

	test("probe-once: a subagent that rebuilds its own router re-probes the pool and is caught", async () => {
		const { trace } = await sharedSessionScenario(true);
		const probes = trace.filter((call) => call.kind === "probe");
		const repeat = probes.find((call, index) => probes.slice(0, index).some((earlier) => earlier.model === call.model));
		const original = probes.find((call) => call.model === repeat?.model);
		if (repeat === undefined || original === undefined) throw new Error("the rebuilt router did not probe again");

		expect(() => assertProbedOnce(trace)).toThrow(
			`probe-once: request #${repeat.seq} probe ${repeat.model}: already probed by request #${original.seq}`,
		);
	});

	test("blacklist-isolation: a request to a blacklisted model inserted into the trace is named", async () => {
		const { trace } = await blacklistScenario();
		const isolated = trace.find((call) => call.label === "c3");
		if (isolated === undefined) throw new Error("c3 never reached the wire");
		const leaked = { ...isolated, seq: Math.max(...trace.map((call) => call.seq)) + 1, model: "astra" };

		expect(() => assertBlacklistIsolation([...trace, leaked], POLICY)).toThrow(
			`blacklist-isolation: request #${leaked.seq} chat astra: sent while blacklisted (strike 1)`,
		);
	});

	test("blacklist-isolation: a lost blacklist row lets the router call the banned model and is caught", async () => {
		const { trace } = await blacklistScenario((stateDir) => {
			const db = new Database(path.join(stateDir, "state.db"));
			db.run("DELETE FROM blacklist");
			db.close();
		});
		const leaked = trace.find((call) => call.label === "c3" && call.model === "astra");
		if (leaked === undefined) throw new Error("the router kept astra isolated despite the lost blacklist");

		expect(callsFor(trace, "c3")).toEqual(["astra:rejected", "orion:rejected", "vega:text"]);
		expect(() => assertBlacklistIsolation(trace, POLICY)).toThrow(
			`blacklist-isolation: request #${leaked.seq} chat astra: sent while blacklisted (strike 1)`,
		);
	});

	test("fast-track: a first request moved behind a slow probe in the trace is named", async () => {
		const { trace } = await startupScenario();
		const first = trace.find((call) => call.kind === "chat");
		const [slowest] = trace
			.filter((call) => call.kind === "probe" && SLOW_MODELS[call.model] === true)
			.sort((a, b) => a.endedAt - b.endedAt);
		if (first === undefined || slowest === undefined) throw new Error("the startup trace lacks a chat or a slow probe");
		const delayed = { ...first, startedAt: slowest.endedAt, endedAt: slowest.endedAt + 1 };

		expect(() => assertFastTrackDidNotWait([...trace.filter((call) => call !== first), delayed], SLOW_MODELS)).toThrow(
			`fast-track: request #${first.seq} chat astra: started after slow probe #${slowest.seq} (${slowest.model}) ended`,
		);
	});

	test("fast-track: a pool whose fast-track never fires makes the first request wait and is caught", async () => {
		const { trace, reply } = await startupScenario(1);

		expect(reply).toBe("served-by:astra");
		expect(() => assertFastTrackDidNotWait(trace, SLOW_MODELS)).toThrow(
			/^fast-track: request #\d+ chat astra: started after slow probe #\d+ \((orion|vega|nova)\) ended$/,
		);
	});
});
