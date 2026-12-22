import { describe, expect, test } from "bun:test";
import { parseModelsYamlForPoolRouter } from "../src/config.ts";
import { assignModelPools, resolveEffectiveEffort } from "../src/tiering.ts";
import { type DiscoveredModelHint, toPiEffort } from "../src/types.ts";
import { catalogRow } from "./catalog-rows.ts";

describe("declared pools", () => {
	const yaml = (pools: string) => `
providers:
  gw:
    baseUrl: https://gw.example/v1
    apiKey: sk-1
    discovery:
      type: proxy
    poolRouter:
      provider: gw-auto
      pools:
${pools}
`;
	const discovered: DiscoveredModelHint[] = [{ id: "strong" }, { id: "weak" }, { id: "unscored" }, { id: "skipped" }];
	const catalog = [catalogRow("strong", { int: 60 }), catalogRow("weak", { int: 1 })];
	const ids = (assigned: ReturnType<typeof assignModelPools>, key: string) => assigned.pools.get(key)?.map((c) => c.modelId);

	test("a members=all pool holds every discovered model regardless of score, minus exclude", () => {
		const pool = parseModelsYamlForPoolRouter(yaml("        everything: { members: all, exclude: [skipped] }")).pools[0]!;
		const assigned = assignModelPools(pool, discovered, catalog);

		expect(ids(assigned, "everything")).toEqual(["strong", "unscored", "weak"]);
		expect(assigned.pools.get("everything")?.map((c) => c.score)).toEqual([null, null, null]);
		expect(ids(assigned, "high")).toEqual(["strong"]);
		expect(ids(assigned, "low")).toEqual([]);
	});

	test("an added scored pool is another tier: each model joins the highest threshold it meets", () => {
		const pool = parseModelsYamlForPoolRouter(yaml("        floor: { minScore: 0 }")).pools[0]!;
		const assigned = assignModelPools(pool, discovered, catalog);

		expect(ids(assigned, "high")).toEqual(["strong"]);
		expect(ids(assigned, "floor")).toEqual(["weak"]);
	});

	test("low never wins over high when its threshold is not below high's", () => {
		const pool = parseModelsYamlForPoolRouter(yaml("        high: { minScore: 1 }")).pools[0]!;
		const assigned = assignModelPools(pool, discovered, catalog);

		expect(ids(assigned, "high")).toEqual(["strong", "weak"]);
		expect(ids(assigned, "low")).toEqual([]);
	});

	test("warns on unknown members or probe values and on a duplicate pool id", () => {
		const parsed = parseModelsYamlForPoolRouter(yaml("        odd: { members: some, probe: ping }\n        copy: { id: high }"));

		expect(parsed.warnings).toHaveLength(3);
		expect(Object.keys(parsed.pools[0]!.pools)).toEqual(["high", "low", "odd"]);
	});
});

describe("assignModelPools", () => {
	const yaml = `
providers:
  gw:
    baseUrl: https://gw.example/v1
    api: openai-completions
    apiKey: sk-1
    discovery:
      type: proxy
    poolRouter:
      provider: gw-auto
      pools:
        high:
          id: high
          minScore: 35
          defaultEffort: high
          include: ["vip-unranked"]
          exclude: ["grok-excluded"]
          effortOverrides:
            grok-4.7: medium
        low:
          id: low
          minScore: 15
          defaultEffort: low
          include: ["fast-custom"]
          effortOverrides:
            nemotron-3: "off"
`;
	const pool = parseModelsYamlForPoolRouter(yaml).pools[0]!;

	const catalog = [
		catalogRow("gpt-6.2-astra", { int: 60.29 }),
		catalogRow("grok-4.7", { int: 35.18 }),
		catalogRow("grok-excluded", { int: 55 }),
		catalogRow("nemotron-3", { int: 22 }),
		catalogRow("tiny-weak", { int: 8.5 }),
		catalogRow("whisper-large-v3"),
		catalogRow("glm-5.3-flash", { int: 40, reasoning: false }),
	];

	const discovered: DiscoveredModelHint[] = [
		{ id: "gpt-6.2-astra" },
		{ id: "grok-4.7" },
		{ id: "grok-excluded" },
		{ id: "nemotron-3" },
		{ id: "tiny-weak" },
		{ id: "whisper-large-v3" },
		{ id: "vip-unranked" },
		{ id: "fast-custom" },
	];

	test("places ranked models strictly by threshold, ignores unranked/below-threshold, and honors manual include/exclude", () => {
		const assigned = assignModelPools(pool, discovered, catalog);
		const highIds = assigned.pools.get("high")!.map((c) => c.modelId);
		const lowIds = assigned.pools.get("low")!.map((c) => c.modelId);

		expect(highIds).toEqual(["gpt-6.2-astra", "grok-4.7", "vip-unranked"]);
		expect(lowIds).toEqual(["nemotron-3", "fast-custom"]);

		expect(highIds).not.toContain("grok-excluded");
		expect(highIds).not.toContain("whisper-large-v3");
		expect(lowIds).not.toContain("whisper-large-v3");
		expect(lowIds).not.toContain("tiny-weak");

		const astra = assigned.pools.get("high")!.find((c) => c.modelId === "gpt-6.2-astra")!;
		expect(astra.score).toBe(60.29);
		expect(astra.configuredEffort).toBe("high");
		expect(astra.hasEffortOverride).toBe(false);
		expect(astra.rankPosition).toBe(1);

		const grok = assigned.pools.get("high")!.find((c) => c.modelId === "grok-4.7")!;
		expect(grok.configuredEffort).toBe("medium");
		expect(grok.hasEffortOverride).toBe(true);

		const vip = assigned.pools.get("high")!.find((c) => c.modelId === "vip-unranked")!;
		expect(vip.source).toBe("manual");
		expect(vip.score).toBeNull();

		const nem = assigned.pools.get("low")!.find((c) => c.modelId === "nemotron-3")!;
		expect(nem.configuredEffort).toBe("off");
		expect(nem.hasEffortOverride).toBe(true);
	});

	test("keeps pools independent: no model appears in low just because high threshold is higher", () => {
		const assigned = assignModelPools(pool, [{ id: "whisper-large-v3" }, { id: "tiny-weak" }], catalog);
		expect(assigned.pools.get("high")!).toHaveLength(0);
		expect(assigned.pools.get("low")!).toHaveLength(0);
		expect(assigned.unrankedIds).toEqual(["whisper-large-v3"]);
	});

	test("scores a proxied pool id by the catalog model it names and takes that model's reasoning flag", () => {
		const assigned = assignModelPools(pool, [{ id: "zai/GLM-5.3-Flash" }], catalog);
		const [glm] = assigned.pools.get("high")!;

		expect(assigned.pools.get("high")!.map((c) => c.modelId)).toEqual(["zai/GLM-5.3-Flash"]);
		expect(glm?.score).toBe(40);
		expect(glm?.model.reasoning).toBe(false);
	});
});

describe("resolveEffectiveEffort", () => {
	test("applies per-model override > caller explicit effort > pool defaultEffort", () => {
		expect(
			resolveEffectiveEffort({
				configuredEffort: "medium",
				hasEffortOverride: true,
				callerReasoning: toPiEffort("high"),
				callerDisableReasoning: false,
				modelSupportsReasoning: true,
			}),
		).toEqual({ reasoning: toPiEffort("medium"), disableReasoning: false });

		expect(
			resolveEffectiveEffort({
				configuredEffort: "off",
				hasEffortOverride: true,
				callerReasoning: toPiEffort("high"),
				callerDisableReasoning: false,
				modelSupportsReasoning: true,
			}),
		).toEqual({ reasoning: undefined, disableReasoning: true });

		expect(
			resolveEffectiveEffort({
				configuredEffort: "high",
				hasEffortOverride: false,
				callerReasoning: toPiEffort("low"),
				callerDisableReasoning: false,
				modelSupportsReasoning: true,
			}),
		).toEqual({ reasoning: toPiEffort("low"), disableReasoning: false });

		expect(
			resolveEffectiveEffort({
				configuredEffort: "high",
				hasEffortOverride: false,
				callerReasoning: undefined,
				callerDisableReasoning: false,
				modelSupportsReasoning: true,
			}),
		).toEqual({ reasoning: toPiEffort("high"), disableReasoning: false });

		expect(
			resolveEffectiveEffort({
				configuredEffort: "high",
				hasEffortOverride: false,
				callerReasoning: toPiEffort("high"),
				callerDisableReasoning: false,
				modelSupportsReasoning: false,
			}),
		).toEqual({ reasoning: undefined, disableReasoning: false });
	});
});
