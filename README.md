# omp-pool-router

Channel-agnostic dynamic model pool router extension for `omp`.

Reads native `~/.omp/agent/models.yml` as a superset without interfering with direct providers, automatically ranks upstream models by the intelligence score omp's model catalog gives them (the Int column of the `/model` picker), probes eligible models in parallel with a tool-call hello at startup, blocks the first placeholder request until ready (with high-rank fast-track unblocking), tracks latency/error rates, and maintains a global auto-blacklist with exponential cooldown revival.

## Configuration

Add a `poolRouter` block to any existing provider in `~/.omp/agent/models.yml` (direct usage of the native provider remains unaffected), or declare router-only providers under top-level `poolRouter.providers`:

```yaml
providers:
  acme-pool:
    baseUrl: https://pool.acme.example/v1
    api: openai-completions
    apiKey: sk-...
    discovery:
      type: proxy
    modelOverrides:
      gpt-6.2-astra:
        api: openai-responses
    poolRouter:
      provider: acme
      modelRules:
        - match: "^gpt-(5|6)"
          api: openai-responses
        - match: "^claude-"
          api: anthropic-messages
      pools:
        high:
          id: high
          minScore: 30
          defaultEffort: high
          include: []
          exclude: []
          effortOverrides:
            grok-4.7: medium
          fastTrack:
            minScore: 45
            maxLatencyMs: 1200
        low:
          id: low
          minScore: 15
          defaultEffort: low
          fastTrack:
            topN: 3
            maxLatencyMs: 1000
        everything:
          members: all
          probe: text
      probe:
        timeoutMs: 3000
      blacklist:
        consecutiveFailures: 3
        errorRateThreshold: 0.8
        minSamples: 5
        cooldownHours: [6, 24, 72]
```

## Declaring Pools

`high` and `low` always exist. Any other key under `pools` adds a pool registered as `<provider>/<id>`. Each pool declares:

- `members`: `scored` (default) or `all`. Scored pools are tiers: a model joins the one with the highest `minScore` it meets, and unscored models join none. An `all` pool takes every model the provider reports, whatever its score; only `exclude` removes models.
- `probe`: `tool-call` (default) or `text`. A `text` pool accepts a model that answers a plain request with text, so models without tool calling qualify.

Candidates of an `all` pool are ordered by error rate and latency.

## Slash Command

- `/pool-router` or `/pool-router status`
- `/pool-router probe`
- `/pool-router blacklist`
- `/pool-router ban <provider> <modelId>`
- `/pool-router unban <provider> <modelId>`
