# omp-pool-router

Channel-agnostic dynamic model pool router extension for `omp`.

Reads native `~/.omp/agent/models.yml` as a superset without interfering with direct providers, automatically ranks upstream models from Artificial Analysis (`https://artificialanalysis.ai/leaderboards/models`), probes eligible models in parallel with a tool-call hello at startup, blocks the first placeholder request until ready (with high-rank fast-track unblocking), tracks latency/error rates, and maintains a global auto-blacklist with exponential cooldown revival.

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
      probe:
        timeoutMs: 3000
      blacklist:
        consecutiveFailures: 3
        errorRateThreshold: 0.8
        minSamples: 5
        cooldownHours: [6, 24, 72]
```

## Slash Command

- `/pool-router` or `/pool-router status`
- `/pool-router probe`
- `/pool-router refresh-ranks`
- `/pool-router blacklist`
- `/pool-router ban <provider> <modelId>`
- `/pool-router unban <provider> <modelId>`
