import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Api, type AssistantMessage, createAssistantMessageEventStream, type Model } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionUIContext, ProviderConfig } from "@oh-my-pi/pi-coding-agent";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { logger } from "@oh-my-pi/pi-utils";
import { createPoolRouterExtension, resetProcessRuntimeForTests } from "../index.ts";
import { stubExtensionApi, stubExtensionContext, UnstubbedHostMember } from "../omomp-shared/host-stub.ts";
import type { DiscoveredModelHint, RankEntry } from "../src/types.ts";

type CommandHandler = Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];

const tempDirs: string[] = [];

afterEach(() => {
	resetProcessRuntimeForTests();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

function commandContext(notifications: string[]): ExtensionCommandContext {
	const ui: ExtensionUIContext = {
		...createNoOpUIContext(() => false),
		notify: (message) => {
			notifications.push(message);
		},
	};
	const unstubbed = (member: string) => () => Promise.reject(new UnstubbedHostMember("ExtensionCommandContext", member));
	return Object.assign(stubExtensionContext({ ui }), {
		waitForIdle: unstubbed("waitForIdle"),
		newSession: unstubbed("newSession"),
		branch: unstubbed("branch"),
		navigateTree: unstubbed("navigateTree"),
		switchSession: unstubbed("switchSession"),
		reload: unstubbed("reload"),
	});
}

function makeToolCallMessage(model: Model<Api>): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id: "call_ping", name: "ping", arguments: {} }],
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
	};
}

describe("omp-pool-router extension integration", () => {
	test("registers virtual provider placeholders, probes on startup regardless of active model, and shares singleton with subagents", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pool-router-ext-"));
		tempDirs.push(dir);
		const modelsYml = path.join(dir, "models.yml");
		const stateDir = path.join(dir, "state");

		fs.writeFileSync(
			modelsYml,
			`
providers:
  acme-pool:
    baseUrl: https://pool.acme.example/v1
    api: openai-completions
    apiKey: sk-test
    discovery:
      type: proxy
    poolRouter:
      provider: acme
      pools:
        high:
          id: high
          minScore: 30
          defaultEffort: high
        low:
          id: low
          minScore: 15
          defaultEffort: low
      probe:
        timeoutMs: 300
`,
		);

		let probeCount = 0;
		const ranks: RankEntry[] = [
			{ slug: "gpt-6-2-astra", name: "GPT 6.2 Astra", intelligenceIndex: 60, scores: {} },
			{ slug: "glm-4-7-flash", name: "GLM 4.7 Flash", intelligenceIndex: 20, scores: {} },
		];
		const discovered: DiscoveredModelHint[] = [{ id: "gpt-6.2-astra" }, { id: "glm-4.7-flash" }];

		const factory = createPoolRouterExtension({
			modelsPath: modelsYml,
			stateDir,
			fetchRanks: async () => ranks,
			discoverModels: async () => discovered,
			streamFn: (model) => {
				probeCount++;
				const stream = createAssistantMessageEventStream();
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
			},
		});

		const registered: Array<{ name: string; config: ProviderConfig }> = [];
		const commands = new Map<string, CommandHandler>();

		const pi = stubExtensionApi({
			registerProvider: (name, config) => {
				registered.push({ name, config });
			},
			registerCommand: (name, options) => {
				commands.set(name, options.handler);
			},
			on: () => {},
			logger: { ...logger, info: () => {}, warn: () => {}, debug: () => {} },
		});

		factory(pi);
		factory(pi);

		expect(registered.length).toBe(2);
		expect(registered[0]!.name).toBe("acme");
		expect(registered[0]!.config.models?.map((m) => m.id)).toEqual(["high", "low"]);
		expect(registered[0]!.config.api).toBe("omp-pool-router");
		expect(typeof registered[0]!.config.streamSimple).toBe("function");
		const cmd = commands.get("pool-router");
		if (cmd === undefined) throw new Error("pool-router command was not registered");

		await new Promise((r) => setTimeout(r, 80));
		expect(probeCount).toBe(2);

		const notifications: string[] = [];
		const ctx = commandContext(notifications);

		await cmd("status", ctx);
		expect(notifications[0]).toContain("acme");
		expect(notifications[0]).toContain("gpt-6.2-astra");
		expect(notifications[0]).toContain("glm-4.7-flash");

		await cmd("ban acme gpt-6.2-astra", ctx);
		await cmd("blacklist", ctx);
		expect(notifications.at(-1)).toContain("gpt-6.2-astra");

		await cmd("unban acme gpt-6.2-astra", ctx);
		await cmd("blacklist", ctx);
		expect(notifications.at(-1)).not.toContain("gpt-6.2-astra");
	});
});
