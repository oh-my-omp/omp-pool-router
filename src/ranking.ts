import type { EffortSetting, RankEntry, RankingConfig } from "./types.ts";

export const ARTIFICIAL_ANALYSIS_LEADERBOARD_URL = "https://artificialanalysis.ai/leaderboards/models";
export const ARTIFICIAL_ANALYSIS_API_URL = "https://artificialanalysis.ai/api/v2/language/models";

const KNOWN_ROUTE_PREFIXES = new Set([
	"openai",
	"anthropic",
	"google",
	"xai",
	"meta",
	"meta-llama",
	"deepseek",
	"qwen",
	"alibaba",
	"mistralai",
	"nvidia",
	"cerebras",
	"groq",
	"together",
	"fireworks",
	"deepinfra",
	"openrouter",
	"minimax",
	"zhipu",
	"zai",
	"moonshot",
	"moonshotai",
	"stepfun",
	"cohere",
	"perplexity",
	"ifm",
	"stealth",
	"inclusionai",
	"poolside",
	"liquid",
	"dots-studio",
	"thinkingmachines",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeModelKey(raw: string): string {
	let value = raw.trim();
	const slashIndex = value.indexOf("/");
	if (slashIndex > 0) {
		const prefix = value.slice(0, slashIndex).toLowerCase();
		if (KNOWN_ROUTE_PREFIXES.has(prefix)) {
			value = value.slice(slashIndex + 1);
		}
	}
	value = value.replace(/:(free|exacto|extended|beta)$/i, "");
	return value
		.toLowerCase()
		.replace(/[._\s]+/g, "-")
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "");
}

function extractNumericRecord(raw: unknown): Record<string, number> {
	if (!isRecord(raw)) return {};
	const scores: Record<string, number> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (typeof value === "number" && Number.isFinite(value)) {
			scores[key] = value;
		}
	}
	return scores;
}

function unescapeNextFlightPayload(html: string): string[] {
	const chunks: string[] = [];
	const regex = /self\.__next_f\.push\(\[\s*\d+\s*,\s*"((?:[^"\\]|\\.)*)"\s*\]\)/g;
	let match: RegExpExecArray | null = regex.exec(html);
	while (match !== null) {
		const rawChunk = match[1];
		if (rawChunk !== undefined) {
			try {
				chunks.push(JSON.parse(`"${rawChunk}"`) as string);
			} catch {
				chunks.push(rawChunk.replace(/\\"/g, '"').replace(/\\\\/g, "\\"));
			}
		}
		match = regex.exec(html);
	}
	return chunks;
}

function extractJsonObjectsWithIntelligenceIndex(text: string): Record<string, unknown>[] {
	const results: Record<string, unknown>[] = [];
	const marker = '"intelligenceIndex":';
	let searchFrom = 0;
	while (searchFrom < text.length) {
		const idx = text.indexOf(marker, searchFrom);
		if (idx < 0) break;
		searchFrom = idx + marker.length;

		let depth = 0;
		let inString = false;
		let start = -1;
		for (let pos = idx - 1; pos >= 0; pos--) {
			const ch = text[pos];
			if (ch === '"') {
				let backslashes = 0;
				for (let b = pos - 1; b >= 0 && text[b] === "\\"; b--) backslashes++;
				if (backslashes % 2 === 0) inString = !inString;
				continue;
			}
			if (inString) continue;
			if (ch === "}") depth++;
			else if (ch === "{") {
				if (depth === 0) {
					start = pos;
					break;
				}
				depth--;
			}
		}
		if (start < 0) continue;

		depth = 0;
		inString = false;
		let escaped = false;
		let end = -1;
		for (let pos = start; pos < text.length; pos++) {
			const ch = text[pos];
			if (inString) {
				if (escaped) escaped = false;
				else if (ch === "\\") escaped = true;
				else if (ch === '"') inString = false;
				continue;
			}
			if (ch === '"') inString = true;
			else if (ch === "{") depth++;
			else if (ch === "}") {
				depth--;
				if (depth === 0) {
					end = pos + 1;
					break;
				}
			}
		}
		if (end < 0) continue;
		searchFrom = Math.max(searchFrom, end);

		try {
			const parsed: unknown = JSON.parse(text.slice(start, end));
			if (isRecord(parsed)) results.push(parsed);
		} catch {}
	}
	return results;
}

export function parseArtificialAnalysisHtml(html: string): RankEntry[] {
	const chunks = unescapeNextFlightPayload(html);
	const corpus = chunks.length > 0 ? chunks.join("\n") : html;
	const objects = extractJsonObjectsWithIntelligenceIndex(corpus);
	const seen = new Set<string>();
	const entries: RankEntry[] = [];

	for (const obj of objects) {
		const intelligenceIndex = obj.intelligenceIndex;
		if (typeof intelligenceIndex !== "number" || !Number.isFinite(intelligenceIndex)) continue;
		const release = isRecord(obj.release) ? obj.release : undefined;
		const slug =
			(release && typeof release.slug === "string" && release.slug.trim()) || (typeof obj.slug === "string" && obj.slug.trim()) || "";
		const name =
			(typeof obj.name === "string" && obj.name.trim()) || (release && typeof release.name === "string" && release.name.trim()) || slug;
		if (!slug && !name) continue;
		const suffix = typeof obj.suffix === "string" && obj.suffix.trim().length > 0 ? obj.suffix.trim() : undefined;
		const dedupeKey = `${slug}|${suffix ?? ""}|${name}`;
		if (seen.has(dedupeKey)) continue;
		seen.add(dedupeKey);

		entries.push({
			slug: slug || normalizeModelKey(name),
			name,
			suffix,
			intelligenceIndex,
			scores: extractNumericRecord(obj.scores),
			isReasoning: typeof obj.isReasoning === "boolean" ? obj.isReasoning : undefined,
			contextWindowTokens:
				typeof obj.contextWindowTokens === "number" && Number.isFinite(obj.contextWindowTokens) ? obj.contextWindowTokens : undefined,
		});
	}

	return entries;
}

export function parseArtificialAnalysisApiJson(payload: unknown): RankEntry[] {
	if (!isRecord(payload) || !Array.isArray(payload.data)) return [];
	const entries: RankEntry[] = [];
	for (const item of payload.data) {
		if (!isRecord(item)) continue;
		const evals = isRecord(item.evaluations) ? item.evaluations : {};
		const directScore =
			typeof item.intelligence_index === "number"
				? item.intelligence_index
				: typeof item.intelligenceIndex === "number"
					? item.intelligenceIndex
					: typeof evals.artificial_analysis_intelligence_index === "number"
						? evals.artificial_analysis_intelligence_index
						: undefined;
		if (directScore === undefined || !Number.isFinite(directScore)) continue;
		const slug = typeof item.slug === "string" && item.slug.trim() ? item.slug.trim() : "";
		const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : slug;
		if (!slug && !name) continue;
		const scores: Record<string, number> = {
			...extractNumericRecord(item.scores),
			...extractNumericRecord(item.evaluations),
		};
		const suffix = typeof item.suffix === "string" && item.suffix.trim().length > 0 ? item.suffix.trim() : undefined;
		entries.push({
			slug: slug || normalizeModelKey(name),
			name,
			suffix,
			intelligenceIndex: directScore,
			scores,
			isReasoning: typeof item.is_reasoning === "boolean" ? item.is_reasoning : undefined,
			contextWindowTokens:
				typeof item.context_window === "number" && Number.isFinite(item.context_window) ? item.context_window : undefined,
		});
	}
	return entries;
}

export interface FetchRankOptions {
	readonly fetchImpl?: typeof fetch;
	readonly timeoutMs?: number;
}

export async function fetchArtificialAnalysisRanks(config: RankingConfig, options: FetchRankOptions = {}): Promise<readonly RankEntry[]> {
	const fetchFn = options.fetchImpl ?? fetch;
	const timeoutMs = options.timeoutMs ?? 15_000;

	if (config.apiKey) {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			const response = await fetchFn(ARTIFICIAL_ANALYSIS_API_URL, {
				headers: { "x-api-key": config.apiKey, Accept: "application/json" },
				signal: controller.signal,
			});
			if (response.ok) {
				const json: unknown = await response.json();
				const parsed = parseArtificialAnalysisApiJson(json);
				if (parsed.length > 0) return parsed;
			}
		} finally {
			clearTimeout(timer);
		}
	}

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetchFn(ARTIFICIAL_ANALYSIS_LEADERBOARD_URL, {
			headers: { Accept: "text/html,application/xhtml+xml" },
			signal: controller.signal,
		});
		if (!response.ok) {
			throw new Error(`Artificial Analysis leaderboard HTTP ${response.status}`);
		}
		const html = await response.text();
		const entries = parseArtificialAnalysisHtml(html);
		if (entries.length === 0) {
			throw new Error("Artificial Analysis leaderboard returned zero parsable models");
		}
		return entries;
	} finally {
		clearTimeout(timer);
	}
}

export interface MatchModelRankOptions {
	readonly metric: string;
	readonly preferredEffort?: EffortSetting;
	readonly aliases?: Readonly<Record<string, string>>;
}

export interface MatchedRank {
	readonly slug: string;
	readonly name: string;
	readonly suffix?: string;
	readonly score: number;
	readonly entry: RankEntry;
}

function readMetricScore(entry: RankEntry, metric: string): number | undefined {
	if (metric === "intelligenceIndex" || metric === "intelligence_index") {
		return entry.intelligenceIndex;
	}
	const score = entry.scores[metric];
	return typeof score === "number" && Number.isFinite(score) ? score : undefined;
}

function suffixMatchesEffort(suffix: string | undefined, effort: EffortSetting): boolean {
	if (!suffix) return false;
	const tokens = suffix
		.split(",")
		.map((part) => part.trim().toLowerCase())
		.filter((part) => part.length > 0);
	if (effort === "off") {
		return tokens.some((token) => token === "non-reasoning" || token === "no reasoning" || token === "off" || token === "none");
	}
	return tokens.includes(effort);
}

export function matchModelRank(modelId: string, entries: readonly RankEntry[], options: MatchModelRankOptions): MatchedRank | undefined {
	const aliasTarget = options.aliases?.[modelId];
	const targetKey = normalizeModelKey(aliasTarget ?? modelId);
	if (!targetKey) return undefined;

	const candidates = entries.filter((entry) => {
		const slugKey = normalizeModelKey(entry.slug);
		const nameKey = normalizeModelKey(entry.name);
		const strippedNameKey = normalizeModelKey(entry.name.replace(/\s*\([^)]*\)\s*$/, ""));
		return slugKey === targetKey || nameKey === targetKey || strippedNameKey === targetKey;
	});

	if (candidates.length === 0) return undefined;

	const scored = candidates
		.map((entry) => ({ entry, score: readMetricScore(entry, options.metric) }))
		.filter((item): item is { entry: RankEntry; score: number } => item.score !== undefined);

	if (scored.length === 0) return undefined;

	if (options.preferredEffort) {
		const exactEffort = scored.find((item) => suffixMatchesEffort(item.entry.suffix, options.preferredEffort!));
		if (exactEffort) {
			return {
				slug: exactEffort.entry.slug,
				name: exactEffort.entry.name,
				suffix: exactEffort.entry.suffix,
				score: exactEffort.score,
				entry: exactEffort.entry,
			};
		}
	}

	const defaultEntry = scored.find((item) => item.entry.suffix === undefined);
	const best = defaultEntry ?? scored.reduce((acc, item) => (item.score > acc.score ? item : acc));
	return {
		slug: best.entry.slug,
		name: best.entry.name,
		suffix: best.entry.suffix,
		score: best.score,
		entry: best.entry,
	};
}
