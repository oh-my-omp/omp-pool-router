# omp-pool-router Design

Channel-agnostic dynamic model pool router for `omp` with native `models.yml` superset configuration, Artificial Analysis leaderboard auto-tiering, parallel startup tool-call probing with early fast-track unblocking, latency/error metrics, and global auto-blacklist with exponential cooldown revival.

- Approved: 2026-12-07

## Goals

- Provide two completely independent placeholder models (high tier and low tier) per configured pool provider, without requiring the user to track unstable upstream model lists.
- Support native `models.yml` directly as a superset without interfering with direct `models.yml` providers (`providers.<name>.poolRouter` keeps native `<name>` intact while registering a separate virtual router provider; top-level `poolRouter.providers.<name>` configures router-only providers).
- Support both main sessions and subagents transparently through `pi.registerProvider` and shared process-wide runtime state.
- Automatically rank and assign models using Artificial Analysis (`https://artificialanalysis.ai/leaderboards/models` or optional Data API) with configurable thresholds, manual pool include/exclude overrides, pool default effort, and per-model effort overrides.
- Probe all eligible pooled models in parallel on `omp` startup (regardless of selected model) using a minimal/off-effort tool-call hello with a 3s timeout.
- Block the first placeholder request until probing settles, with immediate early-win fast-track selection when a high-ranked model passes quickly.
- Persist latency, error rates, and a global auto-blacklist with exponential cooldown revival across sessions and processes.

## Non-Goals / Anti-Goals

- Never downgrade or fall back across pools (`high` never falls back to `low` and vice versa).
- Never auto-rank or admit unranked models into automatic sorting (unranked models enter only via explicit manual `include`).
- Never pull unrequested third-party community scraper leaderboards.
- Never mutate or interfere with direct `models.yml` usage.
