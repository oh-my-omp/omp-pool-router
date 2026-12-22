import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as piAi from "@oh-my-pi/pi-ai";
import * as catalogIdentity from "@oh-my-pi/pi-catalog/identity";
import * as catalogMetrics from "@oh-my-pi/pi-catalog/identity/metrics";
import * as catalogReference from "@oh-my-pi/pi-catalog/identity/reference";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import * as pluginLoader from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { createPoolRouterExtension, POOL_ROUTER_API, resetProcessRuntimeForTests } from "../index.ts";
import { describeProbeGaps, type MemberKind, probeMembers } from "../omomp-shared/host-probe.ts";

type Probe = { readonly owner: string; readonly target: object; readonly members: Readonly<Record<string, MemberKind>> };

const tempDirs: string[] = [];

afterEach(() => {
	resetProcessRuntimeForTests();
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pool-router-host-"));
	tempDirs.push(dir);
	return dir;
}

const MODULE_PROBES: readonly Probe[] = [
	{ owner: "@oh-my-pi/pi-ai", target: piAi, members: { streamSimple: "function", createAssistantMessageEventStream: "function" } },
	{
		owner: "AssistantMessageEventStream",
		target: piAi.createAssistantMessageEventStream(),
		members: { push: "function", end: "function" },
	},
	{ owner: "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader", target: pluginLoader, members: { getPluginSettings: "function" } },
	{ owner: "@oh-my-pi/pi-catalog/identity", target: catalogIdentity, members: { classifyModel: "function" } },
	{ owner: "@oh-my-pi/pi-catalog/identity/metrics", target: catalogMetrics, members: { CatalogMetricsIndex: "function" } },
	{
		owner: "@oh-my-pi/pi-catalog/identity/reference",
		target: catalogReference,
		members: { buildModelReferenceIndex: "function", resolveModelReference: "function" },
	},
];

async function realExtensionApi(): Promise<ExtensionAPI> {
	const { promise, resolve } = Promise.withResolvers<ExtensionAPI>();
	await loadExtensionFromFactory(resolve, tempDir(), new EventBus(), new ExtensionRuntime(), "host-internals-probe");
	return promise;
}

async function probes(): Promise<Probe[]> {
	const api = await realExtensionApi();
	return [
		...MODULE_PROBES,
		{
			owner: "ExtensionAPI",
			target: api,
			members: { registerProvider: "function", registerCommand: "function", on: "function", logger: "object" },
		},
		{ owner: "ExtensionAPI.logger", target: api.logger, members: { info: "function", warn: "function", debug: "function" } },
	];
}

function gaps(list: readonly Probe[]): string[] {
	return list.flatMap(({ owner, target, members }) => {
		const found = describeProbeGaps(owner, probeMembers(target, members));
		return found === "" ? [] : [found];
	});
}

describe("host modules and members the production code calls", () => {
	test("all exist in the installed omp with the kind the plugin calls them as", async () => {
		expect(gaps(await probes())).toEqual([]);
	});
});

describe("the real host extension loader", () => {
	test("registers every declared pool id as a selectable model", async () => {
		const dir = tempDir();
		const modelsPath = path.join(dir, "models.yml");
		fs.writeFileSync(
			modelsPath,
			`
providers:
  local-pool:
    baseUrl: http://127.0.0.1:9/v1
    api: openai-completions
    poolRouter:
      provider: local
      pools:
        anything: { members: all, probe: text }
        extra: { id: renamed, minScore: 5 }
`,
		);
		const runtime = new ExtensionRuntime();
		const factory = createPoolRouterExtension({ modelsPath, stateDir: path.join(dir, "state"), modelCatalog: () => [] });
		await loadExtensionFromFactory(factory, dir, new EventBus(), runtime, "omp-pool-router");

		expect(runtime.pendingProviderRegistrations.flatMap(({ config }) => config.models?.map((model) => model.id))).toEqual([
			"high",
			"low",
			"anything",
			"renamed",
		]);
	});

	test("queues one router provider per configured pool and binds the pool-router command and session hooks", async () => {
		const dir = tempDir();
		const modelsPath = path.join(dir, "models.yml");
		fs.writeFileSync(
			modelsPath,
			`
providers:
  local-pool:
    baseUrl: http://127.0.0.1:9/v1
    api: openai-completions
    poolRouter:
      provider: local
`,
		);
		const runtime = new ExtensionRuntime();
		const factory = createPoolRouterExtension({ modelsPath, stateDir: path.join(dir, "state"), modelCatalog: () => [] });
		const extension = await loadExtensionFromFactory(factory, dir, new EventBus(), runtime, "omp-pool-router");

		expect(
			runtime.pendingProviderRegistrations.map(({ name, config }) => ({
				name,
				api: config.api,
				models: config.models?.map((model) => model.id),
				streams: typeof config.streamSimple,
			})),
		).toEqual([{ name: "local", api: POOL_ROUTER_API, models: ["high", "low"], streams: "function" }]);
		expect([...extension.commands.keys()]).toEqual(["pool-router"]);
		expect(
			["session_start", "session_switch", "agent_start", "turn_start", "session_shutdown"].filter(
				(event) => !extension.handlers.has(event),
			),
		).toEqual([]);
	});
});
