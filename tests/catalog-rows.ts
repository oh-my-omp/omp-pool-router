import type { Api, Model } from "@oh-my-pi/pi-ai";
import { classifyModel } from "@oh-my-pi/pi-catalog/identity";

export function catalogRow(id: string, facts: { readonly int?: number; readonly reasoning?: boolean } = {}): Model<Api> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: "catalog",
		baseUrl: "https://catalog.invalid/v1",
		reasoning: facts.reasoning ?? true,
		input: ["text"],
		supportsTools: true,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 16384,
		compat: undefined,
		identity: classifyModel("catalog", id, { lenient: true }),
		...(facts.int !== undefined ? { int: facts.int } : {}),
	};
}
