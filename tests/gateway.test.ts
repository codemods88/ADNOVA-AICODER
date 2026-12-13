import { afterAll, describe, expect, test } from 'bun:test'
import {
  GatewayError,
  ModelGateway,
  OpenAiCompatibleProvider,
  OllamaProvider,
  defaultModelsFor,
  loadConfig,
  unpricedPaidModels,
  type ModelInfo,
  type ProviderConfig,
} from '@adnova/core'

/** A tiny OpenAI-compatible SSE server used to exercise real HTTP streaming. */
let mode: 'text' | 'tool' | 'rate-limit-once' | 'always-500' = 'text'
let requests = 0
let lastPayload: any = null

const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  async fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === '/models') {
      return Response.json({ data: [{ id: 'fake-model' }] })
    }
    if (url.pathname !== '/chat/completions') return new Response('nope', { status: 404 })
    requests += 1
    lastPayload = await req.json().catch(() => ({}))
    const payload = lastPayload as { model?: string }
    if (mode === 'always-500' && payload.model !== 'fake-model') {
      return new Response('upstream exploded', { status: 500 })
    }
    if (mode === 'rate-limit-once' && requests === 1) {
      return new Response('slow down', { status: 429 })
    }
    const encoder = new TextEncoder()
    const stream = new ReadableStream({
      start(controller) {
        const send = (obj: unknown) =>
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`))
        send({ choices: [{ delta: { content: 'Hello ' } }] })
        send({ choices: [{ delta: { content: 'world' } }] })
        if (mode === 'tool') {
          send({
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"path":' } },
                  ],
                },
              },
            ],
          })
          send({
            choices: [
              {
                delta: {
                  tool_calls: [{ index: 0, function: { arguments: '"README.md"}' } }],
                },
                finish_reason: 'tool_calls',
              },
            ],
          })
        } else {
          send({ choices: [{ delta: {}, finish_reason: 'stop' }] })
        }
        send({ usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 }, choices: [] })
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        controller.close()
      },
    })
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
  },
})

const baseUrl = `http://127.0.0.1:${server.port}`

function makeGateway(
  options: {
    inputPrice?: number
    contextWindow?: number
    modelName?: string
    apiKey?: string
    budgetFor?: (userId: string) => { limitUsd: number; spentUsd: number; dailyLimitUsd?: number; dailySpentUsd?: number } | undefined
    onBlocked?: (record: { userId?: string; window: 'daily' | 'monthly'; modelId: string; limitUsd: number; spentUsd: number }) => void
  } = {},
) {
  const config: ProviderConfig = {
    id: 'fake',
    kind: 'openai',
    label: 'Fake OpenAI',
    baseUrl,
    apiKey: options.apiKey,
    enabled: true,
    models: [{ name: options.modelName ?? 'fake-model' }],
  }
  const models: ModelInfo[] = [
    {
      id: 'fake:fake-model',
      providerId: 'fake',
      name: options.modelName ?? 'fake-model',
      label: 'Fake',
      contextWindow: options.contextWindow ?? 128000,
      inputPerMTokens: options.inputPrice ?? 0,
      outputPerMTokens: options.inputPrice ?? 0,
      local: (options.inputPrice ?? 0) === 0,
      supportsTools: true,
    },
  ]
  const gateway = new ModelGateway({
    models,
    providers: [new OpenAiCompatibleProvider(config)],
    spendLimitUsd: 0,
    retryDelayMs: 1,
    sleep: async () => undefined,
    budgetFor: options.budgetFor,
    onBlocked: options.onBlocked,
  })
  return gateway
}

afterAll(() => server.stop(true))

describe('OpenAI-compatible gateway', () => {
  test('streams text and records usage', async () => {
    mode = 'text'
    const gateway = makeGateway()
    const chunks: string[] = []
    let tokens = 0
    for await (const chunk of gateway.stream({
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      if (chunk.delta) chunks.push(chunk.delta)
      if (chunk.usage) tokens = chunk.usage.totalTokens
    }
    expect(chunks.join('')).toBe('Hello world')
    expect(tokens).toBe(18)
  })

  test('assembles streamed tool calls', async () => {
    mode = 'tool'
    requests = 0
    const gateway = makeGateway()
    const result = await gateway.complete({
      messages: [{ role: 'user', content: 'read the readme' }],
    })
    expect(result.toolCalls).toHaveLength(1)
    expect(result.toolCalls[0]!.function.name).toBe('read_file')
    expect(JSON.parse(result.toolCalls[0]!.function.arguments)).toEqual({ path: 'README.md' })
  })

  test('retries a rate-limited request', async () => {
    mode = 'rate-limit-once'
    requests = 0
    const gateway = makeGateway()
    const result = await gateway.complete({ messages: [{ role: 'user', content: 'retry please' }] })
    expect(result.text).toBe('Hello world')
    expect(requests).toBe(2)
  })

  test('falls back to the configured fallback model', async () => {
    mode = 'always-500'
    const failingConfig: ProviderConfig = {
      id: 'broken',
      kind: 'openai',
      label: 'Broken',
      baseUrl,
      enabled: true,
      models: [{ name: 'broken-model' }],
    }
    const goodConfig: ProviderConfig = {
      id: 'fake',
      kind: 'openai',
      label: 'Good',
      baseUrl,
      enabled: true,
      models: [{ name: 'fake-model' }],
    }
    const models: ModelInfo[] = [
      {
        id: 'broken:broken-model',
        providerId: 'broken',
        name: 'broken-model',
        label: 'Broken',
        contextWindow: 32_000,
        inputPerMTokens: 0,
        outputPerMTokens: 0,
        local: true,
        supportsTools: true,
      },
      {
        id: 'fake:fake-model',
        providerId: 'fake',
        name: 'fake-model',
        label: 'Good',
        contextWindow: 32_000,
        inputPerMTokens: 0,
        outputPerMTokens: 0,
        local: true,
        supportsTools: true,
      },
    ]
    const gateway = new ModelGateway({
      models,
      providers: [new OpenAiCompatibleProvider(failingConfig), new OpenAiCompatibleProvider(goodConfig)],
      fallbacks: { 'broken:broken-model': ['fake:fake-model'] },
      retryDelayMs: 1,
      sleep: async () => undefined,
      maxRetries: 0,
    })
    const result = await gateway.complete({
      model: 'broken:broken-model',
      messages: [{ role: 'user', content: 'fallback' }],
    })
    expect(result.text).toBe('Hello world')
    expect(result.modelId).toBe('fake:fake-model')
  })

  test('uses a larger-window model when the requested one overflows', async () => {
    mode = 'text'
    const config: ProviderConfig = {
      id: 'fake',
      kind: 'openai',
      label: 'Fake',
      baseUrl,
      enabled: true,
      models: [{ name: 'small-model' }, { name: 'large-model' }],
    }
    const models: ModelInfo[] = [
      {
        id: 'fake:small-model',
        providerId: 'fake',
        name: 'small-model',
        label: 'Small',
        contextWindow: 2000,
        inputPerMTokens: 0,
        outputPerMTokens: 0,
        local: true,
        supportsTools: true,
      },
      {
        id: 'fake:large-model',
        providerId: 'fake',
        name: 'large-model',
        label: 'Large',
        contextWindow: 128000,
        inputPerMTokens: 0,
        outputPerMTokens: 0,
        local: true,
        supportsTools: true,
      },
    ]
    const gateway = new ModelGateway({
      models,
      providers: [new OpenAiCompatibleProvider(config)],
      retryDelayMs: 1,
      sleep: async () => undefined,
      maxRetries: 0,
    })
    const result = await gateway.complete({
      model: 'fake:small-model',
      messages: [{ role: 'user', content: 'y'.repeat(9000) }],
    })
    expect(result.text).toBe('Hello world')
    expect(result.modelId).toBe('fake:large-model')
  })

  test('reports the requested model\u2019s error instead of the last fallback', async () => {
    mode = 'always-500'
    const failing: ProviderConfig = {
      id: 'broken',
      kind: 'openai',
      label: 'Broken',
      baseUrl,
      apiKey: 'sk-test',
      enabled: true,
      models: [{ name: 'broken-model' }],
    }
    // A dead endpoint on the fallback: connecting fails immediately.
    const dead: ProviderConfig = {
      id: 'dead',
      kind: 'openai',
      label: 'Dead',
      baseUrl: 'http://127.0.0.1:1/v1',
      apiKey: 'sk-test',
      enabled: true,
      models: [{ name: 'dead-model' }],
    }
    const models: ModelInfo[] = ['broken', 'dead'].map((providerId) => ({
      id: `${providerId}:${providerId}-model`,
      providerId,
      name: `${providerId}-model`,
      label: providerId,
      contextWindow: 128000,
      inputPerMTokens: 0,
      outputPerMTokens: 0,
      local: true,
      supportsTools: true,
    }))
    const gateway = new ModelGateway({
      models,
      providers: [new OpenAiCompatibleProvider(failing), new OpenAiCompatibleProvider(dead)],
      fallbacks: { 'broken:broken-model': ['dead:dead-model'] },
      retryDelayMs: 1,
      sleep: async () => undefined,
      maxRetries: 0,
    })
    let message = ''
    try {
      await gateway.complete({
        model: 'broken:broken-model',
        messages: [{ role: 'user', content: 'hi' }],
      })
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }
    expect(message).toContain('HTTP 500')
    expect(message).toContain('Fallback models also failed')
    expect(message).toContain('dead:dead-model')
  })

  test('refuses a paid model when the provider has no key and the limit is zero', async () => {
    mode = 'text'
    const gateway = makeGateway({ inputPrice: 3 })
    await expect(
      gateway.complete({ messages: [{ role: 'user', content: 'hi' }] }),
    ).rejects.toBeInstanceOf(GatewayError)
    try {
      await gateway.complete({ messages: [{ role: 'user', content: 'hi' }] })
    } catch (err) {
      expect((err as GatewayError).code).toBe('spend_limit')
    }
  })

  test('allows a paid model when its provider has an API key attached', async () => {
    mode = 'text'
    const gateway = makeGateway({ inputPrice: 3, apiKey: 'sk-test' })
    const result = await gateway.complete({ messages: [{ role: 'user', content: 'hi' }] })
    expect(result.text).toBe('Hello world')
  })

  test('rejects conversations that exceed the context window', async () => {
    mode = 'text'
    const gateway = makeGateway({ contextWindow: 100 })
    try {
      await gateway.complete({ messages: [{ role: 'user', content: 'x'.repeat(2000) }] })
      throw new Error('expected a context overflow')
    } catch (err) {
      expect((err as GatewayError).code).toBe('context_overflow')
    }
  })

  test('reports provider health from the models endpoint', async () => {
    const gateway = makeGateway()
    const health = await gateway.health(true)
    expect(health[0]?.ok).toBe(true)
    expect(health[0]?.detail).toContain('model(s)')
    expect((await gateway.listModels()).map((model) => model.name)).toEqual(['fake-model'])
  })

  test('reports a failing provider check with the real HTTP status', async () => {
    const provider = new OpenAiCompatibleProvider({
      id: 'broken',
      kind: 'openai',
      label: 'Broken',
      baseUrl: `${baseUrl}/missing`,
      apiKey: 'sk-test',
      enabled: true,
      models: [{ name: 'fake-model' }],
    })
    const health = await provider.health()
    expect(health.ok).toBe(false)
    expect(health.detail).toContain('HTTP 404')
  })
})

describe('Ollama adapter', () => {
  test('streams NDJSON content, tool calls and usage', async () => {
    const ollama = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === '/api/version') return Response.json({ version: '0.5.0' })
        if (url.pathname === '/api/tags') return Response.json({ models: [{ name: 'qwen2.5-coder:7b' }] })
        if (url.pathname === '/api/chat') {
          const lines = [
            JSON.stringify({ message: { role: 'assistant', content: 'Working' } }),
            JSON.stringify({ message: { content: ' on it' } }),
            JSON.stringify({
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{ function: { name: 'list_files', arguments: { path: '.' } } }],
              },
            }),
            JSON.stringify({ done: true, prompt_eval_count: 30, eval_count: 9, done_reason: 'stop' }),
          ]
          return new Response(lines.join('\n') + '\n', {
            headers: { 'content-type': 'application/x-ndjson' },
          })
        }
        return new Response('not found', { status: 404 })
      },
    })
    const config: ProviderConfig = {
      id: 'ollama-test',
      kind: 'ollama',
      label: 'Ollama test',
      baseUrl: `http://127.0.0.1:${ollama.port}`,
      enabled: true,
      models: [{ name: 'qwen2.5-coder:7b' }],
    }
    const provider = new OllamaProvider(config)
    let text = ''
    let toolNames: string[] = []
    let totalTokens = 0
    for await (const chunk of provider.chat({
      model: 'qwen2.5-coder:7b',
      messages: [{ role: 'user', content: 'list files' }],
    })) {
      if (chunk.delta) text += chunk.delta
      if (chunk.toolCalls) toolNames = chunk.toolCalls.map((call) => call.function.name)
      if (chunk.usage) totalTokens = chunk.usage.totalTokens
    }
    expect(text).toContain('Working on it')
    expect(toolNames).toContain('list_files')
    expect(totalTokens).toBe(39)

    const health = await provider.health()
    expect(health.ok).toBe(true)
    expect((await provider.listModels())).toEqual(['qwen2.5-coder:7b'])
    ollama.stop(true)
  })

  test('reports a helpful error when Ollama is unreachable', async () => {
    const provider = new OllamaProvider({
      id: 'offline',
      kind: 'ollama',
      label: 'Offline',
      baseUrl: 'http://127.0.0.1:9',
      enabled: false,
      models: [{ name: 'x' }],
    })
    const health = await provider.health()
    expect(health.ok).toBe(false)
    expect(health.detail).toContain('127.0.0.1:9')
  })
})

describe('gateway budget resolution', () => {
  test('checks a planning-style call that only carries a user id', async () => {
    const blocks: Array<{ userId?: string; window: 'daily' | 'monthly'; modelId: string }> = []
    const gateway = makeGateway({
      inputPrice: 0.5,
      budgetFor: () => ({ limitUsd: 2, spentUsd: 3 }),
      onBlocked: (record) => blocks.push(record),
    })
    let error: unknown
    try {
      await gateway.complete({
        userId: 'u1',
        messages: [{ role: 'user', content: 'plan this task' }],
      })
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(GatewayError)
    expect((error as GatewayError).code).toBe('spend_limit')
    expect((error as Error).message).toContain('monthly allotment')
    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toMatchObject({ userId: 'u1', window: 'monthly', modelId: 'fake:fake-model' })
  })
})

describe('per-run budget', () => {
  test('refuses the model call when the monthly allowance is spent', async () => {
    const gateway = makeGateway({ inputPrice: 0.5 })
    let error: unknown
    try {
      for await (const _chunk of gateway.stream({
        messages: [{ role: 'user', content: 'hello' }],
        budget: { limitUsd: 1, spentUsd: 1.5 },
      })) {
        // no chunks should arrive
      }
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(GatewayError)
    expect((error as GatewayError).code).toBe('spend_limit')
    expect((error as Error).message).toContain('monthly allotment')
  })

  test('allows the call while the allowance still has room', async () => {
    mode = 'text'
    const gateway = makeGateway({ inputPrice: 0.5 })
    let text = ''
    for await (const chunk of gateway.stream({
      messages: [{ role: 'user', content: 'hello' }],
      budget: { limitUsd: 10, spentUsd: 2 },
    })) {
      if (chunk.delta) text += chunk.delta
    }
    expect(text).toBe('Hello world')
  })
})

describe('unpriced paid models', () => {
  test('refuses the call without contacting the provider and names the model', async () => {
    mode = 'text'
    const config: ProviderConfig = {
      id: 'fake',
      kind: 'openai',
      label: 'Fake OpenAI',
      baseUrl,
      enabled: true,
      models: [{ name: 'unpriced-model' }],
    }
    const models: ModelInfo[] = [
      {
        id: 'fake:unpriced-model',
        providerId: 'fake',
        name: 'unpriced-model',
        label: 'Unpriced',
        contextWindow: 128000,
        inputPerMTokens: 0,
        outputPerMTokens: 0,
        local: false,
        supportsTools: true,
      },
    ]
    const gateway = new ModelGateway({
      models,
      providers: [new OpenAiCompatibleProvider(config)],
      spendLimitUsd: 100,
      retryDelayMs: 1,
      sleep: async () => undefined,
    })
    const before = requests
    let error: unknown
    try {
      for await (const _chunk of gateway.stream({
        messages: [{ role: 'user', content: 'hello' }],
      })) {
        // no chunks expected
      }
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(GatewayError)
    expect((error as Error).message).toContain('fake:unpriced-model')
    expect((error as Error).message).toContain('no price configured')
    expect(requests).toBe(before)
  })
})

describe('budget soft landing', () => {
  test('accepts a valid threshold and clamps invalid values to the default', () => {
    expect(loadConfig({ ADNOVA_BUDGET_SOFT_LIMIT_PERCENT: '80' }).budgetSoftLimitPercent).toBe(80)
    expect(loadConfig({ ADNOVA_BUDGET_SOFT_LIMIT_PERCENT: '0' }).budgetSoftLimitPercent).toBe(95)
    expect(loadConfig({ ADNOVA_BUDGET_SOFT_LIMIT_PERCENT: 'nope' }).budgetSoftLimitPercent).toBe(95)
    expect(loadConfig({}).budgetSoftLimitPercent).toBe(95)
  })
  function dualModelGateway(
    softLimitPercent?: number,
    budgetFor?: (userId: string) => { limitUsd: number; spentUsd: number },
  ) {
    const provider = new OpenAiCompatibleProvider({
      id: 'fake',
      kind: 'openai',
      label: 'Fake OpenAI',
      baseUrl,
      enabled: true,
      models: [{ name: 'fake-model' }, { name: 'free-model' }],
    })
    const models: ModelInfo[] = [
      {
        id: 'fake:fake-model',
        providerId: 'fake',
        name: 'fake-model',
        label: 'Fake',
        contextWindow: 128000,
        inputPerMTokens: 0.5,
        outputPerMTokens: 0.5,
        local: false,
        supportsTools: true,
      },
      {
        id: 'fake:free-model',
        providerId: 'fake',
        name: 'free-model',
        label: 'Free',
        contextWindow: 128000,
        inputPerMTokens: 0,
        outputPerMTokens: 0,
        local: true,
        supportsTools: true,
      },
    ]
    return new ModelGateway({
      models,
      providers: [provider],
      spendLimitUsd: 0,
      retryDelayMs: 1,
      sleep: async () => undefined,
      softLimitPercent,
      budgetFor,
    })
  }

  test('uses the free model once the monthly budget reaches the soft threshold', async () => {
    mode = 'text'
    const gateway = dualModelGateway()
    const ids: string[] = []
    for await (const chunk of gateway.stream({
      model: 'fake:fake-model',
      messages: [{ role: 'user', content: 'hello' }],
      budget: { limitUsd: 100, spentUsd: 96 },
    })) {
      if (chunk.modelId) ids.push(chunk.modelId)
    }
    expect(ids).toContain('fake:free-model')
    expect(ids).not.toContain('fake:fake-model')
    expect(lastPayload.model).toBe('free-model')
  })

  test('uses a run\'s in-flight spend even when the ledger reports less', async () => {
    mode = 'text'
    // The ledger only records spend when a run finishes; the runtime reports
    // this run's own accrued cost, which must trigger soft landing too.
    const gateway = dualModelGateway(undefined, () => ({ limitUsd: 100, spentUsd: 90 }))
    const ids: string[] = []
    for await (const chunk of gateway.stream({
      model: 'fake:fake-model',
      userId: 'u1',
      budget: { limitUsd: 100, spentUsd: 96 },
      messages: [{ role: 'user', content: 'hello' }],
    })) {
      if (chunk.modelId) ids.push(chunk.modelId)
    }
    expect(ids).toContain('fake:free-model')
    expect(lastPayload.model).toBe('free-model')
  })

  test('keeps the paid model below the threshold and honours a custom threshold', async () => {
    mode = 'text'
    const below = dualModelGateway()
    const paidIds: string[] = []
    for await (const chunk of below.stream({
      model: 'fake:fake-model',
      messages: [{ role: 'user', content: 'hello' }],
      budget: { limitUsd: 100, spentUsd: 50 },
    })) {
      if (chunk.modelId) paidIds.push(chunk.modelId)
    }
    expect(paidIds).toContain('fake:fake-model')
    expect(lastPayload.model).toBe('fake-model')

    const early = dualModelGateway(50)
    const earlyIds: string[] = []
    for await (const chunk of early.stream({
      model: 'fake:fake-model',
      messages: [{ role: 'user', content: 'hello' }],
      budget: { limitUsd: 100, spentUsd: 60 },
    })) {
      if (chunk.modelId) earlyIds.push(chunk.modelId)
    }
    expect(earlyIds).toContain('fake:free-model')
  })
})

describe('image input', () => {
  test('sends an attached image as an image_url part', async () => {
    mode = 'text'
    lastPayload = null
    const gateway = makeGateway()
    const chunks: string[] = []
    for await (const chunk of gateway.stream({
      messages: [
        {
          role: 'user',
          content: 'Look at this screenshot',
          images: [{ mimeType: 'image/png', base64: 'aGVsbG8=' }],
        },
      ],
    })) {
      if (chunk.delta) chunks.push(chunk.delta)
    }
    expect(chunks.join('')).toBe('Hello world')
    expect(lastPayload.messages[0].content).toEqual([
      { type: 'text', text: 'Look at this screenshot' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } },
    ])
  })

  test('marks known image-capable model families as vision models', () => {
    const models = defaultModelsFor({
      id: 'openai',
      kind: 'openai',
      label: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      enabled: true,
      models: [{ name: 'gpt-4o-mini' }, { name: 'qwen2.5-coder:7b' }, { name: 'llava:13b' }],
    })
    expect(models.map((model) => model.supportsVision)).toEqual([true, false, true])
  })
})

describe('model registry defaults', () => {
  test('flags paid models that have no usable price', () => {
    const base = {
      providerId: 'p',
      label: 'M',
      contextWindow: 1000,
      supportsTools: true,
    }
    const priced = { ...base, id: 'p:priced', name: 'priced', inputPerMTokens: 1, outputPerMTokens: 2, local: false }
    const noOutput = { ...base, id: 'p:no-output', name: 'no-output', inputPerMTokens: 1, outputPerMTokens: 0, local: false }
    const local = { ...base, id: 'p:local', name: 'local', inputPerMTokens: 0, outputPerMTokens: 0, local: true }
    expect(unpricedPaidModels([priced, noOutput, local]).map((model) => model.id)).toEqual([
      'p:no-output',
    ])
  })

  test('local models are free and cloud models carry a price', () => {
    const local = defaultModelsFor({
      id: 'ollama',
      kind: 'ollama',
      label: 'Ollama',
      baseUrl: 'http://127.0.0.1:11434',
      enabled: true,
      models: [{ name: 'qwen2.5-coder:7b' }],
    })
    expect(local[0]!.inputPerMTokens).toBe(0)
    expect(local[0]!.local).toBe(true)

    const cloud = defaultModelsFor({
      id: 'openai',
      kind: 'openai',
      label: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      enabled: true,
      models: [{ name: 'gpt-4o-mini', inputPerMTokens: 0.15, outputPerMTokens: 0.6 }],
    })
    expect(cloud[0]!.inputPerMTokens).toBeGreaterThan(0)
    expect(cloud[0]!.local).toBe(false)
  })

  test('a free-tier cloud model still gets a cloud-sized context window', () => {
    const models = defaultModelsFor({
      id: 'Nvidia',
      kind: 'openai',
      label: 'Nvidia',
      baseUrl: 'https://integrate.api.nvidia.com/v1',
      enabled: true,
      models: [{ name: 'nemotron-3-ultra', local: true }],
    })
    expect(models[0]!.local).toBe(true)
    expect(models[0]!.contextWindow).toBe(128000)
  })
})
