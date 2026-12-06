import { describe, expect, test } from "bun:test";
import { matchModelRank, normalizeModelKey, parseArtificialAnalysisApiJson, parseArtificialAnalysisHtml } from "../src/ranking.ts";
import type { RankEntry } from "../src/types.ts";

describe("normalizeModelKey", () => {
	test("strips common provider prefixes and normalizes separators", () => {
		expect(normalizeModelKey("grok-4.7")).toBe("grok-4-7");
		expect(normalizeModelKey("cerebras/qwen-3.8-27b")).toBe("qwen-3-8-27b");
		expect(normalizeModelKey("openai/gpt-5.1")).toBe("gpt-5-1");
		expect(normalizeModelKey("IFM/K2-Horizon-375B-A23B")).toBe("k2-horizon-375b-a23b");
		expect(normalizeModelKey("nvidia/nemotron_3_ultra_550b:free")).toBe("nemotron-3-ultra-550b");
	});
});

describe("parseArtificialAnalysisHtml", () => {
	test("extracts model entries with release slug, suffix, intelligenceIndex and sub-scores", () => {
		const sampleHtml = `<script>self.__next_f.push([1,"[{\\"id\\":\\"a1\\",\\"release\\":{\\"slug\\":\\"grok-4-7\\",\\"name\\":\\"Grok 4.7\\"},\\"name\\":\\"Grok 4.7 (High)\\",\\"shortName\\":\\"Grok 4.7 (high)\\",\\"suffix\\":\\"High\\",\\"isReasoning\\":true,\\"contextWindowTokens\\":500000,\\"intelligenceIndex\\":35.18,\\"scores\\":{\\"frontiercode-2-0\\":0.275,\\"terminalbench-4-1\\":0.247}},{\\"id\\":\\"a2\\",\\"release\\":{\\"slug\\":\\"grok-4-7\\",\\"name\\":\\"Grok 4.7\\"},\\"name\\":\\"Grok 4.7 (Low)\\",\\"shortName\\":\\"Grok 4.7 (low)\\",\\"suffix\\":\\"Low\\",\\"isReasoning\\":true,\\"contextWindowTokens\\":500000,\\"intelligenceIndex\\":31.13,\\"scores\\":{\\"frontiercode-2-0\\":0.218}}]"])</script>`;
		const entries = parseArtificialAnalysisHtml(sampleHtml);
		expect(entries).toHaveLength(2);
		expect(entries[0]).toEqual({
			slug: "grok-4-7",
			name: "Grok 4.7 (High)",
			suffix: "High",
			intelligenceIndex: 35.18,
			scores: { "frontiercode-2-0": 0.275, "terminalbench-4-1": 0.247 },
			isReasoning: true,
			contextWindowTokens: 500000,
		});
		expect(entries[1]!.suffix).toBe("Low");
		expect(entries[1]!.intelligenceIndex).toBe(31.13);
	});
});

describe("parseArtificialAnalysisApiJson", () => {
	test("extracts models from v2 API envelope", () => {
		const payload = {
			data: [
				{
					slug: "gpt-6-2-astra",
					name: "GPT 6.2 Astra",
					intelligence_index: 44.5,
					evaluations: { coding_index: 48.2 },
				},
			],
		};
		const entries = parseArtificialAnalysisApiJson(payload);
		expect(entries).toHaveLength(1);
		expect(entries[0]!.slug).toBe("gpt-6-2-astra");
		expect(entries[0]!.intelligenceIndex).toBe(44.5);
		expect(entries[0]!.scores.coding_index).toBe(48.2);
	});
});

describe("matchModelRank", () => {
	const entries: RankEntry[] = [
		{
			slug: "grok-4-7",
			name: "Grok 4.7 (Low)",
			suffix: "Low",
			intelligenceIndex: 31.13,
			scores: { "frontiercode-2-0": 0.218 },
		},
		{
			slug: "grok-4-7",
			name: "Grok 4.7 (High)",
			suffix: "High",
			intelligenceIndex: 35.18,
			scores: { "frontiercode-2-0": 0.275 },
		},
		{
			slug: "glm-4-7-flash",
			name: "GLM 4.7 Flash",
			intelligenceIndex: 22.4,
			scores: {},
		},
	];

	test("prefers matching effort variant when preferredEffort is specified", () => {
		const lowMatch = matchModelRank("grok-4.7", entries, { metric: "intelligenceIndex", preferredEffort: "low" });
		expect(lowMatch?.score).toBe(31.13);
		expect(lowMatch?.slug).toBe("grok-4-7");

		const highMatch = matchModelRank("grok-4.7", entries, { metric: "intelligenceIndex", preferredEffort: "high" });
		expect(highMatch?.score).toBe(35.18);
	});

	test("returns undefined for unranked models with no fuzzy guess fallback", () => {
		expect(matchModelRank("totally-unknown-whisper-v9", entries, { metric: "intelligenceIndex" })).toBeUndefined();
		expect(matchModelRank("grok-4.7-mini-unlisted", entries, { metric: "intelligenceIndex" })).toBeUndefined();
	});

	test("respects explicit alias mapping and custom metric", () => {
		const matched = matchModelRank("my-custom-grok", entries, {
			metric: "frontiercode-2-0",
			preferredEffort: "high",
			aliases: { "my-custom-grok": "grok-4-7" },
		});
		expect(matched?.score).toBe(0.275);
		expect(matched?.slug).toBe("grok-4-7");
	});
});
