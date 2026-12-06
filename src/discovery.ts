import type { Api } from "@oh-my-pi/pi-ai";
import { resolveConfigValue, resolveHeaders } from "./config.ts";
import type { DiscoveredModelHint, PoolProviderConfig } from "./types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildDiscoveryUrl(pool: PoolProviderConfig): string {
	const base = pool.baseUrl.replace(/\/+$/, "");
	const discovery = pool.discovery;
	if (!discovery) return `${base}/models`;
	switch (discovery.type) {
		case "ollama":
			return base.endsWith("/v1") ? `${base.slice(0, -3)}/api/tags` : `${base}/api/tags`;
		case "openai-models-list": {
			if (discovery.injectV1 === false) return `${base}/models`;
			return base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
		}
		case "litellm":
			return base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
		case "openrouter":
		case "proxy":
		case "lm-studio":
		case "llama.cpp":
		case "apple-foundation-models":
			return `${base}/models`;
	}
}

function inferApiFromRow(row: Record<string, unknown>, fallback: Api): Api {
	const explicit = typeof row.api === "string" ? row.api.trim() : "";
	if (explicit === "openai-completions" || explicit === "openai-responses" || explicit === "anthropic-messages") {
		return explicit;
	}
	const endpoints = Array.isArray(row.supported_endpoints) ? row.supported_endpoints : [];
	const endpointStrings = endpoints.filter((e): e is string => typeof e === "string");
	if (endpointStrings.includes("/v1/responses") && !endpointStrings.includes("/v1/chat/completions")) {
		return "openai-responses";
	}
	if (endpointStrings.includes("/v1/messages") && !endpointStrings.includes("/v1/chat/completions")) {
		return "anthropic-messages";
	}
	return fallback;
}

function parseModelListPayload(payload: unknown, defaultApi: Api): DiscoveredModelHint[] {
	const items: unknown[] = Array.isArray(payload)
		? payload
		: isRecord(payload) && Array.isArray(payload.data)
			? payload.data
			: isRecord(payload) && Array.isArray(payload.models)
				? payload.models
				: [];

	const hints: DiscoveredModelHint[] = [];
	const seen = new Set<string>();
	for (const item of items) {
		if (!isRecord(item)) continue;
		const id = (typeof item.id === "string" && item.id.trim()) || (typeof item.name === "string" && item.name.trim()) || "";
		if (!id || seen.has(id)) continue;
		seen.add(id);

		const contextWindow =
			typeof item.context_length === "number" && item.context_length > 0
				? item.context_length
				: typeof item.context_window === "number" && item.context_window > 0
					? item.context_window
					: typeof item.max_context_length === "number" && item.max_context_length > 0
						? item.max_context_length
						: undefined;

		const maxTokens =
			typeof item.max_output_tokens === "number" && item.max_output_tokens > 0
				? item.max_output_tokens
				: typeof item.max_completion_tokens === "number" && item.max_completion_tokens > 0
					? item.max_completion_tokens
					: undefined;

		hints.push({
			id,
			name: typeof item.display_name === "string" ? item.display_name : typeof item.name === "string" ? item.name : id,
			api: inferApiFromRow(item, defaultApi),
			contextWindow,
			maxTokens,
		});
	}
	return hints;
}

export interface DiscoverModelsOptions {
	readonly fetchImpl?: typeof fetch;
	readonly env?: Readonly<Record<string, string | undefined>>;
}

export async function discoverPoolModels(
	pool: PoolProviderConfig,
	options: DiscoverModelsOptions = {},
): Promise<readonly DiscoveredModelHint[]> {
	const env = options.env ?? process.env;
	const byId = new Map<string, DiscoveredModelHint>();

	for (const staticModel of pool.models) {
		byId.set(staticModel.id, {
			id: staticModel.id,
			name: staticModel.name,
			api: staticModel.api,
			reasoning: staticModel.reasoning,
			input: staticModel.input,
			contextWindow: staticModel.contextWindow,
			maxTokens: staticModel.maxTokens,
			supportsTools: staticModel.supportsTools,
		});
	}

	if (!pool.discovery) {
		return [...byId.values()];
	}

	const fetchFn = options.fetchImpl ?? fetch;
	const url = buildDiscoveryUrl(pool);
	const headers: Record<string, string> = {
		Accept: "application/json",
		...(resolveHeaders(pool.headers, env) ?? {}),
	};
	const apiKey = pool.auth === "none" ? undefined : resolveConfigValue(pool.apiKey, env);
	if (apiKey && !headers.Authorization && !headers.authorization) {
		headers.Authorization = `Bearer ${apiKey}`;
	}

	const controller = new AbortController();
	const timeoutMs = pool.discovery.timeoutMs ?? 8000;
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetchFn(url, { headers, signal: controller.signal });
		if (!response.ok) {
			throw new Error(`Discovery HTTP ${response.status} from ${url}`);
		}
		const payload: unknown = await response.json();
		for (const hint of parseModelListPayload(payload, pool.api)) {
			if (!byId.has(hint.id)) byId.set(hint.id, hint);
		}
	} finally {
		clearTimeout(timer);
	}

	return [...byId.values()];
}
