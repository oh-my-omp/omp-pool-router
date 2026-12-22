# omp-pool-router

面向 `omp` 的通用动态模型池路由插件（与具体渠道无关）。

直接以超集方式读取原生 `~/.omp/agent/models.yml`（不影响原有渠道直连），按 omp 模型目录给出的智力分（即 `/model` 选择器的 Int 列）自动排档，在 `omp` 启动时并行对候选模型做最小/关闭 effort 的 tool-call hello 探测，对两个完全独立的高低档占位符模型提供首条消息阻塞与高排名快速插队，并在全局持久化响应时间、错误率与带指数退避冷却复活的自动黑名单，原生支持主会话与 subagent。

## 配置示例

在 `~/.omp/agent/models.yml` 的任意 provider 下添加 `poolRouter` 块（保留原渠道直连不受影响），或在顶层 `poolRouter.providers` 下声明仅走插件路由的渠道：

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
        translate:
          id: translate
          exclude: []
      probe:
        timeoutMs: 3000
      blacklist:
        consecutiveFailures: 3
        errorRateThreshold: 0.8
        minSamples: 5
        cooldownHours: [6, 24, 72]
```

## 翻译池

`pools.translate` 可选，声明后注册 `<provider>/translate`。渠道报告的每个模型都是候选，不看目录评分，也不要求有评分，只有 `exclude` 能剔除。模型对一条纯文本翻译请求返回文字即可用，所以不支持工具调用的模型也能入选。候选按错误率和延迟排序。用 `modelRoles.omp-thinking-translator: <provider>/translate` 把它绑定给思考翻译器。

## 斜杠命令

- `/pool-router` 或 `/pool-router status`：查看各池排名、探测结果、延迟与错误率
- `/pool-router probe`：重新读取 omp 模型目录的当前分数并立即并行探测
- `/pool-router blacklist`：查看全局黑名单与剩余冷却时间
- `/pool-router ban <provider> <modelId>`：手动全局拉黑
- `/pool-router unban <provider> <modelId>`：手动解除黑名单
