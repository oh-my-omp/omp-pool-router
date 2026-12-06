import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import type { BlacklistConfig, BlacklistEntry, BlacklistState, ModelMetricsSnapshot, ProbeOutcome, RankEntry } from "./types.ts";

export interface RequestMetricInput {
	readonly ok: boolean;
	readonly ttftMs?: number;
	readonly durationMs: number;
	readonly error?: string;
	readonly at?: number;
}

export interface CachedRanks {
	readonly fetchedAt: number;
	readonly entries: readonly RankEntry[];
}

interface RawMetricsRow {
	provider: string;
	model_id: string;
	total_requests: number;
	total_errors: number;
	consecutive_failures: number;
	ttft_sum_ms: number;
	ttft_count: number;
	duration_sum_ms: number;
	duration_count: number;
	last_probe_latency_ms: number | null;
	last_probe_status: string | null;
	last_success_at: number | null;
	last_error_at: number | null;
	last_error_message: string | null;
}

interface RawBlacklistRow {
	provider: string;
	model_id: string;
	reason: string;
	strike_count: number;
	blacklisted_at: number;
	expires_at: number | null;
	manual: number;
}

interface RawRankCacheRow {
	fetched_at: number;
	payload: string;
}

interface RawRecentRow {
	ok: number;
}

const HOUR_MS = 3_600_000;

export class PoolStateStore {
	readonly #db: Database;

	constructor(dbPath: string) {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		this.#db = new Database(dbPath, { create: true });
		this.#db.exec("PRAGMA journal_mode = WAL;");
		this.#db.exec("PRAGMA busy_timeout = 5000;");
		this.#db.exec(`
			CREATE TABLE IF NOT EXISTS rank_cache (
				source TEXT PRIMARY KEY,
				fetched_at INTEGER NOT NULL,
				payload TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS model_metrics (
				provider TEXT NOT NULL,
				model_id TEXT NOT NULL,
				total_requests INTEGER NOT NULL DEFAULT 0,
				total_errors INTEGER NOT NULL DEFAULT 0,
				consecutive_failures INTEGER NOT NULL DEFAULT 0,
				ttft_sum_ms REAL NOT NULL DEFAULT 0,
				ttft_count INTEGER NOT NULL DEFAULT 0,
				duration_sum_ms REAL NOT NULL DEFAULT 0,
				duration_count INTEGER NOT NULL DEFAULT 0,
				last_probe_latency_ms REAL,
				last_probe_status TEXT,
				last_success_at INTEGER,
				last_error_at INTEGER,
				last_error_message TEXT,
				PRIMARY KEY (provider, model_id)
			);
			CREATE TABLE IF NOT EXISTS request_events (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				provider TEXT NOT NULL,
				model_id TEXT NOT NULL,
				ok INTEGER NOT NULL,
				ttft_ms REAL,
				duration_ms REAL NOT NULL,
				at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_request_events_pm ON request_events (provider, model_id, id DESC);
			CREATE TABLE IF NOT EXISTS blacklist (
				provider TEXT NOT NULL,
				model_id TEXT NOT NULL,
				reason TEXT NOT NULL,
				strike_count INTEGER NOT NULL DEFAULT 1,
				blacklisted_at INTEGER NOT NULL,
				expires_at INTEGER,
				manual INTEGER NOT NULL DEFAULT 0,
				PRIMARY KEY (provider, model_id)
			);
		`);
	}

	close(): void {
		this.#db.close();
	}

	saveRankCache(source: string, entries: readonly RankEntry[], fetchedAt = Date.now()): void {
		this.#db
			.query(
				`INSERT INTO rank_cache (source, fetched_at, payload) VALUES (?1, ?2, ?3)
				 ON CONFLICT(source) DO UPDATE SET fetched_at = excluded.fetched_at, payload = excluded.payload`,
			)
			.run(source, fetchedAt, JSON.stringify(entries));
	}

	loadRankCache(source: string): CachedRanks | null {
		const row = this.#db.query<RawRankCacheRow, [string]>("SELECT fetched_at, payload FROM rank_cache WHERE source = ?1").get(source);
		if (!row) return null;
		try {
			const parsed: unknown = JSON.parse(row.payload);
			if (!Array.isArray(parsed)) return null;
			return { fetchedAt: row.fetched_at, entries: parsed as RankEntry[] };
		} catch {
			return null;
		}
	}

	recordProbeResult(provider: string, modelId: string, outcome: ProbeOutcome, blacklistCfg?: BlacklistConfig): void {
		this.#db
			.query(
				`INSERT INTO model_metrics (provider, model_id, last_probe_latency_ms, last_probe_status)
				 VALUES (?1, ?2, ?3, ?4)
				 ON CONFLICT(provider, model_id) DO UPDATE SET
				   last_probe_latency_ms = excluded.last_probe_latency_ms,
				   last_probe_status = excluded.last_probe_status`,
			)
			.run(provider, modelId, outcome.latencyMs, outcome.status);

		if (outcome.status === "pass") {
			const state = this.getBlacklistState(provider, modelId, outcome.checkedAt);
			if (state.kind === "half-open") {
				this.unban(provider, modelId);
				this.#db.query("UPDATE model_metrics SET consecutive_failures = 0 WHERE provider = ?1 AND model_id = ?2").run(provider, modelId);
			}
			return;
		}

		if (blacklistCfg) {
			const state = this.getBlacklistState(provider, modelId, outcome.checkedAt);
			if (state.kind === "half-open") {
				const reason = outcome.status === "error" ? `probe:${outcome.error}` : `probe:${outcome.status}`;
				this.#applyAutoBlacklist(provider, modelId, reason, outcome.checkedAt, blacklistCfg, state.entry.strikeCount + 1);
			}
		}
	}

	recordRequestResult(provider: string, modelId: string, input: RequestMetricInput, blacklistCfg: BlacklistConfig): BlacklistState {
		const at = input.at ?? Date.now();
		const okInt = input.ok ? 1 : 0;
		const ttftAdd = input.ok && input.ttftMs !== undefined ? input.ttftMs : 0;
		const ttftCountAdd = input.ok && input.ttftMs !== undefined ? 1 : 0;

		const existing = this.#db
			.query<RawMetricsRow, [string, string]>("SELECT * FROM model_metrics WHERE provider = ?1 AND model_id = ?2")
			.get(provider, modelId);

		const nextConsecutiveFailures = input.ok ? 0 : (existing?.consecutive_failures ?? 0) + 1;

		this.#db
			.query(
				`INSERT INTO model_metrics (
					provider, model_id, total_requests, total_errors, consecutive_failures,
					ttft_sum_ms, ttft_count, duration_sum_ms, duration_count,
					last_success_at, last_error_at, last_error_message
				) VALUES (?1, ?2, 1, ?3, ?4, ?5, ?6, ?7, 1, ?8, ?9, ?10)
				ON CONFLICT(provider, model_id) DO UPDATE SET
					total_requests = model_metrics.total_requests + 1,
					total_errors = model_metrics.total_errors + ?3,
					consecutive_failures = ?4,
					ttft_sum_ms = model_metrics.ttft_sum_ms + ?5,
					ttft_count = model_metrics.ttft_count + ?6,
					duration_sum_ms = model_metrics.duration_sum_ms + ?7,
					duration_count = model_metrics.duration_count + 1,
					last_success_at = CASE WHEN ?11 = 1 THEN ?8 ELSE model_metrics.last_success_at END,
					last_error_at = CASE WHEN ?11 = 0 THEN ?9 ELSE model_metrics.last_error_at END,
					last_error_message = CASE WHEN ?11 = 0 THEN ?10 ELSE model_metrics.last_error_message END`,
			)
			.run(
				provider,
				modelId,
				input.ok ? 0 : 1,
				nextConsecutiveFailures,
				ttftAdd,
				ttftCountAdd,
				input.durationMs,
				input.ok ? at : null,
				input.ok ? null : at,
				input.ok ? null : (input.error ?? "request failed"),
				okInt,
			);

		this.#db
			.query("INSERT INTO request_events (provider, model_id, ok, ttft_ms, duration_ms, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
			.run(provider, modelId, okInt, input.ttftMs ?? null, input.durationMs, at);

		this.#db
			.query(
				`DELETE FROM request_events
				 WHERE provider = ?1 AND model_id = ?2
				 AND id NOT IN (
				   SELECT id FROM request_events WHERE provider = ?1 AND model_id = ?2 ORDER BY id DESC LIMIT ?3
				 )`,
			)
			.run(provider, modelId, Math.max(blacklistCfg.windowSize * 2, 50));

		const currentState = this.getBlacklistState(provider, modelId, at);

		if (input.ok) {
			if (currentState.kind !== "active" && !currentState.entry.manual) {
				this.unban(provider, modelId);
			}
			return this.getBlacklistState(provider, modelId, at);
		}

		if (currentState.kind === "half-open") {
			this.#applyAutoBlacklist(
				provider,
				modelId,
				input.error ?? "half-open probe failed",
				at,
				blacklistCfg,
				currentState.entry.strikeCount + 1,
			);
			return this.getBlacklistState(provider, modelId, at);
		}

		const windowStats = this.#readRecentWindow(provider, modelId, blacklistCfg.windowSize);
		const exceededConsecutive = nextConsecutiveFailures >= blacklistCfg.consecutiveFailures;
		const exceededRate = windowStats.samples >= blacklistCfg.minSamples && windowStats.errorRate >= blacklistCfg.errorRateThreshold;

		if (exceededConsecutive || exceededRate) {
			const prevStrikes = currentState.kind === "blocked" ? currentState.entry.strikeCount : 0;
			const reason = exceededConsecutive
				? `consecutive failures (${nextConsecutiveFailures}): ${input.error ?? "error"}`
				: `error rate ${(windowStats.errorRate * 100).toFixed(0)}% (${windowStats.errors}/${windowStats.samples})`;
			this.#applyAutoBlacklist(provider, modelId, reason, at, blacklistCfg, prevStrikes + 1);
		}

		return this.getBlacklistState(provider, modelId, at);
	}

	#applyAutoBlacklist(provider: string, modelId: string, reason: string, at: number, cfg: BlacklistConfig, strikeCount: number): void {
		let expiresAt: number | null = null;
		if (!cfg.permanent && cfg.cooldownHours.length > 0) {
			const idx = Math.min(Math.max(0, strikeCount - 1), cfg.cooldownHours.length - 1);
			const hours = cfg.cooldownHours[idx] ?? 6;
			expiresAt = at + Math.round(hours * HOUR_MS);
		}
		this.#db
			.query(
				`INSERT INTO blacklist (provider, model_id, reason, strike_count, blacklisted_at, expires_at, manual)
				 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)
				 ON CONFLICT(provider, model_id) DO UPDATE SET
				   reason = excluded.reason,
				   strike_count = excluded.strike_count,
				   blacklisted_at = excluded.blacklisted_at,
				   expires_at = excluded.expires_at,
				   manual = 0`,
			)
			.run(provider, modelId, reason, strikeCount, at, expiresAt);
	}

	manualBan(provider: string, modelId: string, reason = "manual ban", at = Date.now()): void {
		this.#db
			.query(
				`INSERT INTO blacklist (provider, model_id, reason, strike_count, blacklisted_at, expires_at, manual)
				 VALUES (?1, ?2, ?3, 1, ?4, NULL, 1)
				 ON CONFLICT(provider, model_id) DO UPDATE SET
				   reason = excluded.reason,
				   blacklisted_at = excluded.blacklisted_at,
				   expires_at = NULL,
				   manual = 1`,
			)
			.run(provider, modelId, reason, at);
	}

	unban(provider: string, modelId: string): boolean {
		const res = this.#db.query("DELETE FROM blacklist WHERE provider = ?1 AND model_id = ?2").run(provider, modelId);
		this.#db.query("UPDATE model_metrics SET consecutive_failures = 0 WHERE provider = ?1 AND model_id = ?2").run(provider, modelId);
		return res.changes > 0;
	}

	getBlacklistState(provider: string, modelId: string, now = Date.now()): BlacklistState {
		const row = this.#db
			.query<RawBlacklistRow, [string, string]>("SELECT * FROM blacklist WHERE provider = ?1 AND model_id = ?2")
			.get(provider, modelId);
		if (!row) return { kind: "active" };
		const entry: BlacklistEntry = {
			provider: row.provider,
			modelId: row.model_id,
			reason: row.reason,
			strikeCount: row.strike_count,
			blacklistedAt: row.blacklisted_at,
			expiresAt: row.expires_at,
			manual: row.manual === 1,
		};
		if (entry.manual || entry.expiresAt === null) {
			return { kind: "blocked", entry };
		}
		if (now < entry.expiresAt) {
			return { kind: "blocked", entry };
		}
		return { kind: "half-open", entry };
	}

	listBlacklist(provider?: string): BlacklistEntry[] {
		const rows = provider
			? this.#db.query<RawBlacklistRow, [string]>("SELECT * FROM blacklist WHERE provider = ?1 ORDER BY blacklisted_at DESC").all(provider)
			: this.#db.query<RawBlacklistRow, []>("SELECT * FROM blacklist ORDER BY blacklisted_at DESC").all();
		return rows.map((row) => ({
			provider: row.provider,
			modelId: row.model_id,
			reason: row.reason,
			strikeCount: row.strike_count,
			blacklistedAt: row.blacklisted_at,
			expiresAt: row.expires_at,
			manual: row.manual === 1,
		}));
	}

	#readRecentWindow(provider: string, modelId: string, windowSize: number): { samples: number; errors: number; errorRate: number } {
		const rows = this.#db
			.query<RawRecentRow, [string, string, number]>(
				"SELECT ok FROM request_events WHERE provider = ?1 AND model_id = ?2 ORDER BY id DESC LIMIT ?3",
			)
			.all(provider, modelId, windowSize);
		const samples = rows.length;
		const errors = rows.filter((row) => row.ok === 0).length;
		return { samples, errors, errorRate: samples > 0 ? errors / samples : 0 };
	}

	getMetrics(provider: string, modelId: string, windowSize = 20): ModelMetricsSnapshot | undefined {
		const row = this.#db
			.query<RawMetricsRow, [string, string]>("SELECT * FROM model_metrics WHERE provider = ?1 AND model_id = ?2")
			.get(provider, modelId);
		if (!row) return undefined;
		const recent = this.#readRecentWindow(provider, modelId, windowSize);
		return {
			provider: row.provider,
			modelId: row.model_id,
			totalRequests: row.total_requests,
			totalErrors: row.total_errors,
			recentSamples: recent.samples,
			recentErrors: recent.errors,
			errorRate: recent.samples > 0 ? recent.errorRate : row.total_requests > 0 ? row.total_errors / row.total_requests : 0,
			consecutiveFailures: row.consecutive_failures,
			avgTtftMs: row.ttft_count > 0 ? row.ttft_sum_ms / row.ttft_count : null,
			avgDurationMs: row.duration_count > 0 ? row.duration_sum_ms / row.duration_count : null,
			lastProbeLatencyMs: row.last_probe_latency_ms,
			lastProbeStatus: (row.last_probe_status as ProbeOutcome["status"] | null) ?? null,
			lastSuccessAt: row.last_success_at,
			lastErrorAt: row.last_error_at,
			lastErrorMessage: row.last_error_message,
		};
	}

	listMetrics(provider?: string, windowSize = 20): ModelMetricsSnapshot[] {
		const rows = provider
			? this.#db
					.query<RawMetricsRow, [string]>("SELECT * FROM model_metrics WHERE provider = ?1 ORDER BY total_requests DESC")
					.all(provider)
			: this.#db.query<RawMetricsRow, []>("SELECT * FROM model_metrics ORDER BY total_requests DESC").all();
		return rows.map((row) => {
			const recent = this.#readRecentWindow(row.provider, row.model_id, windowSize);
			return {
				provider: row.provider,
				modelId: row.model_id,
				totalRequests: row.total_requests,
				totalErrors: row.total_errors,
				recentSamples: recent.samples,
				recentErrors: recent.errors,
				errorRate: recent.samples > 0 ? recent.errorRate : row.total_requests > 0 ? row.total_errors / row.total_requests : 0,
				consecutiveFailures: row.consecutive_failures,
				avgTtftMs: row.ttft_count > 0 ? row.ttft_sum_ms / row.ttft_count : null,
				avgDurationMs: row.duration_count > 0 ? row.duration_sum_ms / row.duration_count : null,
				lastProbeLatencyMs: row.last_probe_latency_ms,
				lastProbeStatus: (row.last_probe_status as ProbeOutcome["status"] | null) ?? null,
				lastSuccessAt: row.last_success_at,
				lastErrorAt: row.last_error_at,
				lastErrorMessage: row.last_error_message,
			};
		});
	}
}
