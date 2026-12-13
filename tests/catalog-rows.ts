import type { Api, Model } from "@oh-my-pi/pi-ai";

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
		identity: { class: "unknown", family: "", revision: "" },
		...(facts.int !== undefined ? { int: facts.int } : {}),
	};
}
