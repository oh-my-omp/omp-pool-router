import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PoolStateStore } from "../src/state-store.ts";
import type { BlacklistConfig } from "../src/types.ts";

const tempDirs: string[] = [];

function createTempStore(): PoolStateStore {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pool-router-store-"));
	tempDirs.push(dir);
	return new PoolStateStore(path.join(dir, "state.db"));
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

const defaultBlacklist: BlacklistConfig = {
	consecutiveFailures: 3,
	errorRateThreshold: 0.8,
	minSamples: 5,
	windowSize: 10,
	cooldownHours: [6, 24, 72],
	permanent: false,
};

describe("PoolStateStore", () => {
	test("opens while another process holds the database lock instead of failing with database is locked", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pool-router-store-"));
		tempDirs.push(dir);
		const dbPath = path.join(dir, "state.db");
		const holder = Bun.spawn(
			[
				process.execPath,
				"-e",
				`const { Database } = require("bun:sqlite");
				const db = new Database(${JSON.stringify(dbPath)}, { create: true });
				db.exec("BEGIN EXCLUSIVE; CREATE TABLE held (x INTEGER);");
				console.log("locked");
				Bun.sleepSync(800);
				db.exec("COMMIT;");
				db.close();`,
			],
			{ stdout: "pipe", stderr: "inherit" },
		);
		const reader = holder.stdout.getReader();
		const first = await reader.read();
		expect(new TextDecoder().decode(first.value)).toContain("locked");

		const store = new PoolStateStore(dbPath);
		store.recordProbeResult("p", "m", { status: "pass", latencyMs: 10, checkedAt: Date.now() });
		store.close();
		expect(await holder.exited).toBe(0);
	});

	test("records latency, error rate, and auto-blacklists after consecutive failures with cooldown revival", () => {
		const store = createTempStore();
		const t0 = 1_700_000_000_000;

		store.recordRequestResult("acme", "m1", { ok: true, ttftMs: 400, durationMs: 1200, at: t0 }, defaultBlacklist);
		expect(store.getBlacklistState("acme", "m1", t0)).toEqual({ kind: "active" });

		store.recordRequestResult("acme", "m1", { ok: false, durationMs: 500, error: "502", at: t0 + 1000 }, defaultBlacklist);
		store.recordRequestResult("acme", "m1", { ok: false, durationMs: 600, error: "502", at: t0 + 2000 }, defaultBlacklist);
		expect(store.getBlacklistState("acme", "m1", t0 + 2000)).toEqual({ kind: "active" });

		store.recordRequestResult("acme", "m1", { ok: false, durationMs: 700, error: "502", at: t0 + 3000 }, defaultBlacklist);
		const blocked = store.getBlacklistState("acme", "m1", t0 + 3000);
		expect(blocked.kind).toBe("blocked");
		if (blocked.kind === "blocked") {
			expect(blocked.entry.strikeCount).toBe(1);
			expect(blocked.entry.expiresAt).toBe(t0 + 3000 + 6 * 3600 * 1000);
		}

		const halfOpen = store.getBlacklistState("acme", "m1", t0 + 3000 + 6 * 3600 * 1000 + 1);
		expect(halfOpen.kind).toBe("half-open");

		store.recordRequestResult(
			"acme",
			"m1",
			{ ok: false, durationMs: 800, error: "503", at: t0 + 3000 + 6 * 3600 * 1000 + 2 },
			defaultBlacklist,
		);
		const escalated = store.getBlacklistState("acme", "m1", t0 + 3000 + 6 * 3600 * 1000 + 3);
		expect(escalated.kind).toBe("blocked");
		if (escalated.kind === "blocked") {
			expect(escalated.entry.strikeCount).toBe(2);
			expect(escalated.entry.expiresAt).toBe(t0 + 3000 + 6 * 3600 * 1000 + 2 + 24 * 3600 * 1000);
		}

		const afterSecondCooldown = t0 + 3000 + 30 * 3600 * 1000 + 10;
		store.recordRequestResult("acme", "m1", { ok: true, ttftMs: 300, durationMs: 900, at: afterSecondCooldown }, defaultBlacklist);
		expect(store.getBlacklistState("acme", "m1", afterSecondCooldown + 1)).toEqual({ kind: "active" });

		const metrics = store.getMetrics("acme", "m1");
		expect(metrics?.totalRequests).toBe(6);
		expect(metrics?.totalErrors).toBe(4);
		expect(metrics?.consecutiveFailures).toBe(0);
		expect(metrics?.avgTtftMs).toBe(350);
		store.close();
	});

	test("auto-blacklists when sliding window error rate exceeds threshold", () => {
		const store = createTempStore();
		const t0 = 1_700_000_000_000;
		const cfg: BlacklistConfig = { ...defaultBlacklist, consecutiveFailures: 10, minSamples: 5, errorRateThreshold: 0.8 };
		store.recordRequestResult("p", "m2", { ok: true, ttftMs: 200, durationMs: 500, at: t0 }, cfg);
		for (let i = 1; i <= 4; i++) {
			store.recordRequestResult("p", "m2", { ok: false, durationMs: 500, error: "err", at: t0 + i * 1000 }, cfg);
		}
		const state = store.getBlacklistState("p", "m2", t0 + 5000);
		expect(state.kind).toBe("blocked");
		store.close();
	});

	test("supports manual ban and unban globally", () => {
		const store = createTempStore();
		const t0 = 1_700_000_000_000;
		store.manualBan("p", "m3", "manual", t0);
		const banned = store.getBlacklistState("p", "m3", t0 + 999_999_999);
		expect(banned.kind).toBe("blocked");
		if (banned.kind === "blocked") {
			expect(banned.entry.manual).toBe(true);
			expect(banned.entry.expiresAt).toBeNull();
		}
		expect(store.unban("p", "m3")).toBe(true);
		expect(store.getBlacklistState("p", "m3", t0 + 1_000_000_000)).toEqual({ kind: "active" });
		store.close();
	});
});
