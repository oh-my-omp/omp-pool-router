import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { tr } from "../omomp-shared/i18n.ts";
import type { PoolRouterEngine, ProviderProbeSnapshot } from "./router.ts";
import type { PoolTier } from "./types.ts";

function formatDurationMs(ms: number | null): string {
	if (ms === null) return "-";
	return `${Math.round(ms)}ms`;
}

function formatRemaining(expiresAt: number | null, now: number): string {
	if (expiresAt === null) return tr("permanent", "永久");
	const remainingMs = expiresAt - now;
	if (remainingMs <= 0) return tr("half-open (ready to retry)", "半开（可试探恢复）");
	const totalMinutes = Math.ceil(remainingMs / 60_000);
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	return hours > 0 ? `${hours}h${minutes}m` : `${minutes}m`;
}

export function formatPoolStatus(engine: PoolRouterEngine, now = Date.now()): string {
	const snapshots = engine.getSnapshots();
	if (snapshots.length === 0) {
		return tr(
			"omp-pool-router: no poolRouter providers configured in models.yml",
			"omp-pool-router：models.yml 中未配置任何 poolRouter 渠道",
		);
	}

	const lines: string[] = [tr("omp-pool-router status", "omp-pool-router 状态")];
	for (const snap of snapshots) {
		lines.push(...formatSingleProvider(engine, snap, now));
	}
	return lines.join("\n");
}

function formatSingleProvider(engine: PoolRouterEngine, snap: ProviderProbeSnapshot, now: number): string[] {
	const { config } = snap;
	const stateLabel = snap.probing ? tr("probing...", "探测中...") : tr("ready", "就绪");
	const lines: string[] = [
		"",
		`[${config.virtualProviderName}] (${config.sourceProviderName}, ${stateLabel}) discovered=${snap.discoveredCount} ranks=${snap.ranksCount} unranked-skipped=${snap.unrankedCount}`,
	];
	if (snap.lastError) {
		lines.push(`  error: ${snap.lastError}`);
	}

	for (const tier of ["high", "low"] as const satisfies readonly PoolTier[]) {
		const tierCfg = config.pools[tier];
		const candidates = snap.candidates[tier];
		const lastRoute = engine.getLastRoute(config.virtualProviderName, tier);
		const fastWinner = snap.fastTrackWinners[tier];
		const effortText = tierCfg.defaultEffort ?? "auto";
		const routedText = lastRoute ? ` active=${lastRoute.candidate.modelId}` : "";
		const fastText = fastWinner ? ` fastTrack=${fastWinner}` : "";
		lines.push(
			`  pool ${config.virtualProviderName}/${tierCfg.id} (minScore>=${tierCfg.minScore}, defaultEffort=${effortText}${fastText}${routedText}): ${candidates.length} candidate(s)`,
		);

		for (const candidate of candidates) {
			const probe = snap.probeResults.get(candidate.modelId);
			const metrics = engine.store.getMetrics(config.virtualProviderName, candidate.modelId, config.blacklist.windowSize);
			const banState = engine.store.getBlacklistState(config.virtualProviderName, candidate.modelId, now);
			const probeText = probe
				? probe.status === "pass"
					? `ok:${probe.latencyMs}ms`
					: `${probe.status}:${probe.latencyMs}ms`
				: snap.probing
					? "probing"
					: "skipped";
			const banText =
				banState.kind === "blocked"
					? ` [BANNED ${formatRemaining(banState.entry.expiresAt, now)}]`
					: banState.kind === "half-open"
						? " [HALF-OPEN]"
						: "";
			const scoreText = candidate.score !== null ? candidate.score.toFixed(1) : "manual";
			const effortTag = candidate.configuredEffort ? ` effort=${candidate.configuredEffort}` : "";
			const metricsText =
				metrics && metrics.totalRequests > 0
					? ` req=${metrics.totalRequests} err=${(metrics.errorRate * 100).toFixed(0)}% ttft=${formatDurationMs(metrics.avgTtftMs)}`
					: "";
			lines.push(
				`    #${candidate.rankPosition} ${candidate.modelId} [${candidate.model.api}] score=${scoreText}${effortTag} probe=${probeText}${metricsText}${banText}`,
			);
		}
	}

	return lines;
}

export function formatBlacklist(engine: PoolRouterEngine, now = Date.now()): string {
	const entries = engine.store.listBlacklist();
	if (entries.length === 0) {
		return tr("omp-pool-router: blacklist is empty", "omp-pool-router：全局黑名单为空");
	}
	const lines = [tr("omp-pool-router global blacklist", "omp-pool-router 全局黑名单")];
	for (const entry of entries) {
		lines.push(
			`  ${entry.provider}/${entry.modelId} strikes=${entry.strikeCount} cooldown=${formatRemaining(entry.expiresAt, now)} reason=${entry.reason}`,
		);
	}
	return lines.join("\n");
}

function parseTarget(rest: readonly string[]): { readonly provider: string; readonly modelId: string } | undefined {
	if (rest.length >= 2) {
		return { provider: rest[0]!, modelId: rest.slice(1).join(" ") };
	}
	if (rest.length === 1) {
		const single = rest[0]!;
		const slash = single.indexOf("/");
		if (slash > 0 && slash < single.length - 1) {
			return { provider: single.slice(0, slash), modelId: single.slice(slash + 1) };
		}
	}
	return undefined;
}

export async function handlePoolRouterCommand(
	engine: PoolRouterEngine,
	args: string,
	ctx: Pick<ExtensionCommandContext, "ui">,
): Promise<void> {
	const parts = args
		.trim()
		.split(/\s+/)
		.filter((part) => part.length > 0);
	const sub = (parts[0] ?? "status").toLowerCase();

	switch (sub) {
		case "status":
		case "pools":
		case "stats":
			ctx.ui.notify(formatPoolStatus(engine), "info");
			return;
		case "blacklist":
		case "bans":
			ctx.ui.notify(formatBlacklist(engine), "info");
			return;
		case "probe":
		case "reprobe":
			ctx.ui.notify(tr("omp-pool-router: probing all pool models...", "omp-pool-router：正在重新并行探测所有池内模型..."), "info");
			await engine.reprobeAll(false);
			ctx.ui.notify(formatPoolStatus(engine), "info");
			return;
		case "refresh-ranks":
		case "refresh":
			ctx.ui.notify(
				tr(
					"omp-pool-router: refreshing Artificial Analysis leaderboard and re-probing...",
					"omp-pool-router：正在刷新 Artificial Analysis 榜单并重新探测...",
				),
				"info",
			);
			await engine.refreshRanksAndReprobe();
			ctx.ui.notify(formatPoolStatus(engine), "info");
			return;
		case "unban": {
			const target = parseTarget(parts.slice(1));
			if (!target) {
				ctx.ui.notify(tr("Usage: /pool-router unban <provider> <modelId>", "用法：/pool-router unban <provider> <modelId>"), "warning");
				return;
			}
			const removed = engine.store.unban(target.provider, target.modelId);
			ctx.ui.notify(
				removed
					? tr(`Unbanned ${target.provider}/${target.modelId}`, `已解禁 ${target.provider}/${target.modelId}`)
					: tr(`${target.provider}/${target.modelId} was not blacklisted`, `${target.provider}/${target.modelId} 不在黑名单中`),
				"info",
			);
			return;
		}
		case "ban": {
			const target = parseTarget(parts.slice(1));
			if (!target) {
				ctx.ui.notify(tr("Usage: /pool-router ban <provider> <modelId>", "用法：/pool-router ban <provider> <modelId>"), "warning");
				return;
			}
			engine.store.manualBan(target.provider, target.modelId, "manual command");
			ctx.ui.notify(tr(`Blacklisted ${target.provider}/${target.modelId}`, `已手动拉黑 ${target.provider}/${target.modelId}`), "info");
			return;
		}
		default:
			ctx.ui.notify(
				tr(
					"Usage: /pool-router [status|probe|refresh-ranks|blacklist|ban <provider> <modelId>|unban <provider> <modelId>]",
					"用法：/pool-router [status|probe|refresh-ranks|blacklist|ban <provider> <modelId>|unban <provider> <modelId>]",
				),
				"info",
			);
	}
}
