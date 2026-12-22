import { describe, expect, test } from "bun:test";
import { buildConcreteModel, parseModelsYamlForPoolRouter, resolveConfigValue, resolveModelConfig } from "../src/config.ts";
import { toPiEffort } from "../src/types.ts";

describe("parseModelsYamlForPoolRouter", () => {
	test("extracts providers with poolRouter block and ignores normal providers", () => {
		const yaml = `
providers:
  acme-pool:
    baseUrl: https://pool.acme.example/v1
    api: openai-completions
    apiKey: sk-test-123
    discovery:
      type: proxy
    modelOverrides:
      gpt-6.2-astra:
        api: openai-responses
      grok-4.7:
        compat:
          supportsReasoningEffort: true
    poolRouter:
      provider: acme
      modelRules:
        - match: "^gpt-(5|6)"
          api: openai-responses
        - match: "^claude-"
          api: anthropic-messages
      pools:
        high:
          id: high
          minScore: 32
          defaultEffort: high
          include: ["custom-vip"]
          exclude: ["bad-model"]
          effortOverrides:
            grok-4.7: medium
          fastTrack:
            minScore: 35
            maxLatencyMs: 1100
        low:
          id: low
          minScore: 18
          defaultEffort: low
          effortOverrides:
            glm-4.7-flash: "off"
          fastTrack:
            topN: 2
            maxLatencyMs: 900
      probe:
        timeoutMs: 2500
      blacklist:
        consecutiveFailures: 4
        errorRateThreshold: 0.75
        minSamples: 6
        cooldownHours: [2, 12, 48]
  openai-codex:
    modelOverrides:
      gpt-6.1-sol:
        contextWindow: 650000
`;
		const result = parseModelsYamlForPoolRouter(yaml);
		expect(result.warnings).toEqual([]);
		expect(result.pools).toHaveLength(1);

		const pool = result.pools[0]!;
		expect(pool.sourceProviderName).toBe("acme-pool");
		expect(pool.virtualProviderName).toBe("acme");
		expect(pool.origin).toBe("provider-inline");
		expect(pool.baseUrl).toBe("https://pool.acme.example/v1");
		expect(pool.api).toBe("openai-completions");
		expect(pool.discovery?.type).toBe("proxy");
		expect(pool.pools.high.id).toBe("high");
		expect(pool.pools.high.members).toEqual({ kind: "scored", minScore: 32 });
		expect(pool.pools.high.defaultEffort).toBe("high");
		expect(pool.pools.high.include).toEqual(["custom-vip"]);
		expect(pool.pools.high.exclude).toEqual(["bad-model"]);
		expect(pool.pools.high.effortOverrides).toEqual({ "grok-4.7": "medium" });
		expect(pool.pools.high.fastTrack).toEqual({ minScore: 35, topN: undefined, maxLatencyMs: 1100 });
		expect(pool.pools.low.id).toBe("low");
		expect(pool.pools.low.members).toEqual({ kind: "scored", minScore: 18 });
		expect(pool.pools.low.defaultEffort).toBe("low");
		expect(pool.pools.low.effortOverrides).toEqual({ "glm-4.7-flash": "off" });
		expect(pool.probe.timeoutMs).toBe(2500);
		expect(pool.blacklist.consecutiveFailures).toBe(4);
		expect(pool.blacklist.cooldownHours).toEqual([2, 12, 48]);
	});

	test("supports top-level poolRouter.providers entries without polluting native providers", () => {
		const yaml = `
providers:
  direct-only:
    baseUrl: https://direct.example/v1
    apiKey: sk-direct
poolRouter:
  providers:
    secret-pool:
      baseUrl: https://secret.example/v1
      api: openai-completions
      apiKey: sk-secret
      discovery:
        type: openai-models-list
      pools:
        high:
          id: smart
          minScore: 30
        low:
          id: fast
          minScore: 15
`;
		const result = parseModelsYamlForPoolRouter(yaml);
		expect(result.pools).toHaveLength(1);
		const pool = result.pools[0]!;
		expect(pool.sourceProviderName).toBe("secret-pool");
		expect(pool.virtualProviderName).toBe("secret-pool");
		expect(pool.origin).toBe("top-level");
		expect(pool.pools.high.id).toBe("smart");
		expect(pool.pools.low.id).toBe("fast");
	});

	test("defaults virtual provider name to <source>-auto when inline provider omits provider name", () => {
		const yaml = `
providers:
  my-gateway:
    baseUrl: https://gw.example/v1
    apiKey: sk-gw
    discovery:
      type: proxy
    poolRouter: {}
`;
		const result = parseModelsYamlForPoolRouter(yaml);
		expect(result.pools).toHaveLength(1);
		expect(result.pools[0]!.virtualProviderName).toBe("my-gateway-auto");
		expect(result.pools[0]!.pools.high.id).toBe("high");
		expect(poolHasDefaults(result.pools[0]!)).toBe(true);
	});
});

function poolHasDefaults(pool: { probe: { timeoutMs: number }; blacklist: { cooldownHours: readonly number[] } }): boolean {
	return pool.probe.timeoutMs === 3000 && pool.blacklist.cooldownHours.length > 0;
}

describe("resolveModelConfig & buildConcreteModel", () => {
	test("applies precedence: exact modelOverrides > first matching modelRules > provider defaults", () => {
		const yaml = `
providers:
  gw:
    baseUrl: https://gw.example/v1
    api: openai-completions
    apiKey: sk-1
    headers:
      X-Base: "1"
    compat:
      supportsStore: false
    modelOverrides:
      gpt-6.2-astra:
        api: openai-responses
        contextWindow: 1050000
        compat:
          supportsReasoningEffort: true
    poolRouter:
      provider: gw-auto
      modelRules:
        - match: "^gpt-(5|6)"
          api: openai-responses
          compat:
            supportsDeveloperRole: true
        - match: "^claude-"
          api: anthropic-messages
`;
		const pool = parseModelsYamlForPoolRouter(yaml).pools[0]!;

		const exact = resolveModelConfig(pool, { id: "gpt-6.2-astra" });
		expect(exact.api).toBe("openai-responses");
		expect(exact.contextWindow).toBe(1050000);
		expect(exact.compat?.supportsReasoningEffort).toBe(true);
		expect(exact.compat?.supportsDeveloperRole).toBe(true);
		expect(exact.compat?.supportsStore).toBe(false);

		const ruleMatched = resolveModelConfig(pool, { id: "gpt-5.4-mini" });
		expect(ruleMatched.api).toBe("openai-responses");
		expect(ruleMatched.compat?.supportsDeveloperRole).toBe(true);

		const claudeMatched = resolveModelConfig(pool, { id: "claude-sonnet-5" });
		expect(claudeMatched.api).toBe("anthropic-messages");

		const fallback = resolveModelConfig(pool, { id: "grok-4.7" });
		expect(fallback.api).toBe("openai-completions");

		const concrete = buildConcreteModel(pool, { id: "gpt-6.2-astra" });
		expect(concrete.id).toBe("gpt-6.2-astra");
		expect(concrete.api).toBe("openai-responses");
		expect(concrete.baseUrl).toBe("https://gw.example/v1");
		expect(concrete.headers).toEqual({ "X-Base": "1" });
		expect(concrete.contextWindow).toBe(1050000);
	});

	test("carries a models.yml thinking override onto the routed model and drops one whose mode omp does not know", () => {
		const yaml = `
providers:
  gw:
    baseUrl: https://gw.example/v1
    api: openai-completions
    modelOverrides:
      grok-4.7:
        thinking:
          mode: effort
          efforts: [low, High, off, turbo, xhigh]
          defaultLevel: high
          effortMap:
            low: minimal-wire
            turbo: ignored
          requiresEffort: true
      glm-4.7-flash:
        thinking:
          mode: telepathy
          efforts: [low]
    poolRouter:
      provider: gw-auto
`;
		const pool = parseModelsYamlForPoolRouter(yaml).pools[0]!;
		expect(buildConcreteModel(pool, { id: "grok-4.7" }).thinking).toEqual({
			mode: "effort",
			efforts: [toPiEffort("low"), toPiEffort("high"), toPiEffort("xhigh")],
			defaultLevel: toPiEffort("high"),
			effortMap: { low: "minimal-wire" },
			requiresEffort: true,
		});
		expect(buildConcreteModel(pool, { id: "glm-4.7-flash" }).thinking).toBeUndefined();
	});
});

describe("resolveConfigValue", () => {
	test("resolves env var, !command, and literal value", () => {
		expect(resolveConfigValue("MY_TEST_ENV", { MY_TEST_ENV: "secret-from-env" })).toBe("secret-from-env");
		expect(resolveConfigValue("sk-literal", {})).toBe("sk-literal");
		expect(resolveConfigValue("!printf hello-cmd", {})).toBe("hello-cmd");
	});
});
