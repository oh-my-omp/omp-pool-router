# Changelog

## [Unreleased]

## [0.2.0] - 2026-12-11

### Added

- Channel-agnostic `models.yml` superset dynamic model pool router (`providers.<name>.poolRouter` and top-level `poolRouter.providers.<name>`) with pattern-based `modelRules` protocol/compat overrides.
- Independent `high` / `low` placeholder models supporting both main sessions and subagents, with no cross-pool downgrade.
- Artificial Analysis leaderboard ranking with configurable thresholds, strict unranked exclusion, manual pool include/exclude, pool default effort, and per-model effort overrides.
- Startup parallel minimal/off-effort tool-call hello probing with 3s timeout, first-request blocking, and high-rank fast-track selection.
- Persistent SQLite latency/error statistics, global auto-blacklist with exponential cooldown revival, status-line indicator, and `/pool-router` management command.
