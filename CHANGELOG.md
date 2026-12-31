# Changelog

## [Unreleased]

### Changed

- Updated the shared copy of `i18n.ts` to oh-my-omp/shared@b7108ca.

## [0.4.2] - 2026-12-31

### Changed

- Updated the shared copy of `host-stub.ts` to oh-my-omp/shared@c96d107.

### Fixed

- Pool sources declared with `auth: none` (Ollama, llama.cpp and other keyless local endpoints) are probed and routed, instead of failing before any request is sent. No `Authorization` header is added for them on OpenAI-compatible endpoints.

## [0.4.1] - 2026-12-25

### Changed

- Updated the shared copy of `host-stub.ts` to oh-my-omp/shared@ab50c24.

## [0.4.0] - 2026-12-23

### Added

- Any number of pools beyond `high` and `low`: each declares its members (`scored` by `minScore`, or `all` discovered models) and its probe (`tool-call` or `text`).

## [0.3.1] - 2026-12-15

### Fixed

- Several omp processes starting at once no longer fail to load the extension with `database is locked`: the pool state database now waits up to 5 s for another process's lock before switching to WAL, instead of failing at once.

## [0.3.0] - 2026-12-14

### Breaking Changes

- Pool models are scored by omp's model catalog, the intelligence value the `/model` picker shows in its Int column, instead of the Artificial Analysis leaderboard. Each model has one score, measured at its highest reasoning effort, so `minScore` thresholds and pool order can differ from before.
- Removed the `poolRouter.ranking` settings (`apiKey`, `metric`, `cacheTtlHours`, `aliases`) and the `/pool-router refresh-ranks` command; `/pool-router probe` reads the current catalog scores.

### Changed

- When the provider's model list omits a model's reasoning flag or context window, the pool takes them from the catalog model the id resolves to.

## [0.2.0] - 2026-12-11

### Added

- Channel-agnostic `models.yml` superset dynamic model pool router (`providers.<name>.poolRouter` and top-level `poolRouter.providers.<name>`) with pattern-based `modelRules` protocol/compat overrides.
- Independent `high` / `low` placeholder models supporting both main sessions and subagents, with no cross-pool downgrade.
- Artificial Analysis leaderboard ranking with configurable thresholds, strict unranked exclusion, manual pool include/exclude, pool default effort, and per-model effort overrides.
- Startup parallel minimal/off-effort tool-call hello probing with 3s timeout, first-request blocking, and high-rank fast-track selection.
- Persistent SQLite latency/error statistics, global auto-blacklist with exponential cooldown revival, status-line indicator, and `/pool-router` management command.
