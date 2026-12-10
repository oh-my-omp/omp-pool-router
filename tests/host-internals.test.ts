import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as piAi from "@oh-my-pi/pi-ai";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import * as pluginLoader from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as piUtils from "@oh-my-pi/pi-utils";
import { createPoolRouterExtension, POOL_ROUTER_API, resetProcessRuntimeForTests } from "../index.ts";
import { describeProbeGaps, type MemberKind, probeMembers } from "../omomp-shared/host-probe.ts";

type Probe = { readonly owner: string; readonly target: object; readonly members: Readonly<Record<string, MemberKind>> };

const LOGGER_CALLS: Readonly<Record<string, MemberKind>> = { info: "function", warn: "function", debug: "function" };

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
		members: { push: "function", end: "function", result: "function" },
	},
	{ owner: "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader", target: pluginLoader, members: { getPluginSettings: "function" } },
	{ owner: "@oh-my-pi/pi-utils", target: piUtils, members: { logger: "object" } },
	{ owner: "@oh-my-pi/pi-utils.logger", target: piUtils.logger, members: LOGGER_CALLS },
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
		{ owner: "ExtensionAPI.logger", target: api.logger, members: LOGGER_CALLS },
	];
}

function gaps(list: readonly Probe[]): string[] {
	return list.flatMap(({ owner, target, members }) => {
		const found = describeProbeGaps(owner, probeMembers(target, members));
		return found === "" ? [] : [found];
	});
}

function replacing(target: object, member: string, value: unknown): object {
	return new Proxy(target, { get: (real, key, receiver) => (key === member ? value : Reflect.get(real, key, receiver)) });
}

describe("host modules and members the production code calls", () => {
	test("all exist in the installed omp with the kind the plugin calls them as", async () => {
		expect(gaps(await probes())).toEqual([]);
	});

	test("a member that goes missing or changes kind is reported by owner and name", async () => {
		const mismatches: string[] = [];
		for (const probe of await probes()) {
			for (const [member, kind] of Object.entries(probe.members)) {
				const drifted = kind === "object" ? "drifted" : 0;
				const cases: ReadonlyArray<readonly [unknown, string]> = [
					[undefined, `${probe.owner}.${member}: expected ${kind}, found undefined`],
					[drifted, `${probe.owner}.${member}: expected ${kind}, found ${typeof drifted}`],
				];
				for (const [value, want] of cases) {
					const got = gaps([{ ...probe, target: replacing(probe.target, member, value) }]).join("\n");
					if (got !== want) mismatches.push(`${probe.owner}.${member}=${String(value)}: got "${got}", want "${want}"`);
				}
			}
		}
		expect(mismatches).toEqual([]);
	});
});

describe("the real host extension loader", () => {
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
		const factory = createPoolRouterExtension({ modelsPath, stateDir: path.join(dir, "state"), fetchRanks: async () => [] });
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
