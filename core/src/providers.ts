import { randomUUID } from 'node:crypto'
import type {
  ChatChunk,
  ChatMessage,
  ChatRequest,
  ModelInfo,
  Provider,
  ProviderConfig,
  ProviderHealth,
  ToolCall,
  TokenUsage,
} from './types'
import { GatewayError } from './types'
import { estimateTokens } from './pricing'

const DEFAULT_TIMEOUT_MS = 120_000

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`
}

function headersFor(config: ProviderConfig): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(config.headers ?? {}),
  }
  if (config.apiKey && config.kind === 'anthropic') {
    headers['x-api-key'] = config.apiKey
    headers['anthropic-version'] = '2023-06-01'
  } else if (config.apiKey) {
    headers.authorization = `Bearer ${config.apiKey}`
  }
  return headers
}

/**
 * Calls the provider's /models endpoint so "test" means a real request rather
 * than a check that a key string exists.
 */
async function probeModelEndpoint(
  config: ProviderConfig,
  timeoutMs = 8000,
): Promise<{ ok: boolean; detail: string; models: string[] }> {
  try {
    const response = await fetch(joinUrl(config.baseUrl, 'models'), {
      headers: headersFor(config),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await response.text().catch(() => '')
    if (!response.ok) {
      return {
        ok: false,
        detail: `HTTP ${response.status} from /models${text ? `: ${text.slice(0, 160)}` : ''}`,
        models: [],
      }
    }
    let json: any
    try {
      json = JSON.parse(text)
    } catch {
      return { ok: false, detail: '/models did not return JSON', models: [] }
    }
    const list = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : []
    const models = list
      .map((entry: any) => String(entry.id ?? entry.name ?? ''))
      .filter((name: string) => name.length > 0)
    return { ok: true, detail: `${models.length} model(s) advertised`, models }
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err), models: [] }
  }
}

function toOpenAiMessages(messages: ChatMessage[]): unknown[] {
  return messages.map((m) => {
    if (m.role === 'tool') {
      return { role: 'tool', tool_call_id: m.tool_call_id, content: m.content }
    }
    if (m.images?.length) {
      return {
        role: m.role,
        content: [
          ...(m.content ? [{ type: 'text', text: m.content }] : []),
          ...m.images.map((image) => ({
            type: 'image_url',
            image_url: { url: `data:${image.mimeType};base64,${image.base64}` },
          })),
        ],
      }
    }
    if (m.role === 'assistant' && m.tool_calls?.length) {
      return {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.tool_calls,
      }
    }
    return { role: m.role, content: m.content }
  })
}

async function* parseSse(
  response: Response,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  if (!response.body) throw new Error('Provider returned an empty body')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      if (signal?.aborted) return
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let idx: number
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (!line || line.startsWith(':')) continue
        if (line.startsWith('data:')) {
          const data = line.slice(5).trim()
          if (data) yield data
        }
      }
    }
    const tail = buffer.trim()
    if (tail.startsWith('data:')) yield tail.slice(5).trim()
  } finally {
    reader.releaseLock()
  }
}

async function throwForStatus(response: Response, providerId: string): Promise<void> {
  if (response.ok) return
  const text = await response.text().catch(() => '')
  const detail = text.slice(0, 600)
  // Providers report an oversized conversation as HTTP 400/413 with a message
  // rather than a machine-readable code. Recognise it so the gateway can move
  // to a model with a larger window instead of failing the run outright.
  if (
    (response.status === 400 || response.status === 413) &&
    /context (length|window)|maximum context|too many tokens|token limit|prompt is too long|input is too long|exceeds? the (maximum|model)/i.test(
      detail,
    )
  ) {
    throw new GatewayError(
      `${providerId}: the request exceeded this model's context window. ${detail}`,
      'context_overflow',
      false,
      providerId,
    )
  }
  if (response.status === 429) {
    throw new GatewayError(
      `${providerId}: rate limited (429). ${detail}`,
      'rate_limited',
      true,
      providerId,
    )
  }
  if (response.status === 401 || response.status === 403) {
    throw new GatewayError(
      `${providerId}: authentication failed (${response.status}). Check the provider API key. ${detail}`,
      'provider_error',
      false,
      providerId,
    )
  }
  throw new GatewayError(
    `${providerId}: HTTP ${response.status}. ${detail}`,
    'provider_error',
    response.status >= 500,
    providerId,
  )
}

/** OpenAI-compatible provider: OpenAI, OpenRouter, vLLM, LM Studio, llama.cpp, etc. */
export class OpenAiCompatibleProvider implements Provider {
  readonly kind = 'openai' as const
  constructor(readonly config: ProviderConfig) {}
  get hasKey() {
    return Boolean(this.config.apiKey)
  }
  get id() {
    return this.config.id
  }
  get label() {
    return this.config.label
  }
  get baseUrl() {
    return this.config.baseUrl
  }

  async *chat(request: ChatRequest): AsyncGenerator<ChatChunk> {
    const timeout = AbortSignal.timeout(
      Number(this.config.headers?.__timeoutMs ?? DEFAULT_TIMEOUT_MS),
    )
    const signal = request.signal
      ? AbortSignal.any([request.signal, timeout])
      : timeout
    const body: Record<string, unknown> = {
      model: request.model,
      messages: toOpenAiMessages(request.messages),
      stream: true,
      stream_options: { include_usage: true },
    }
    if (request.tools?.length) {
      body.tools = request.tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }))
      body.tool_choice = request.toolChoice === 'required' ? 'required' : 'auto'
    }
    if (request.temperature !== undefined) body.temperature = request.temperature
    if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens

    let response: Response
    try {
      response = await fetch(joinUrl(this.baseUrl, 'chat/completions'), {
        method: 'POST',
        headers: headersFor(this.config),
        body: JSON.stringify(body),
        signal,
      })
    } catch (err) {
      throw wrapFetchError(err, this.id)
    }
    await throwForStatus(response, this.id)

    const pending = new Map<number, ToolCall>()
    let usage: TokenUsage | undefined
    let finishReason: string | undefined

    for await (const data of parseSse(response, signal)) {
      if (data === '[DONE]') break
      let json: any
      try {
        json = JSON.parse(data)
      } catch {
        continue
      }
      if (json.usage) {
        const promptTokens = json.usage.prompt_tokens ?? 0
        const completionTokens = json.usage.completion_tokens ?? 0
        usage = {
          promptTokens,
          completionTokens,
          totalTokens: json.usage.total_tokens ?? promptTokens + completionTokens,
        }
      }
      const choice = json.choices?.[0]
      if (!choice) continue
      if (choice.finish_reason) finishReason = choice.finish_reason
      const delta = choice.delta ?? {}
      if (delta.content) {
        yield { delta: String(delta.content) }
      }
      for (const tc of delta.tool_calls ?? []) {
        const index = tc.index ?? 0
        const existing = pending.get(index) ?? {
          id: tc.id ?? randomUUID(),
          type: 'function' as const,
          function: { name: '', arguments: '' },
        }
        if (tc.id) existing.id = tc.id
        if (tc.function?.name) existing.function.name += tc.function.name
        if (tc.function?.arguments) existing.function.arguments += tc.function.arguments
        pending.set(index, existing)
      }
      // Tool calls are only complete once the provider ends the turn.
      if (choice.finish_reason && pending.size > 0) {
        yield { toolCalls: [...pending.values()], finishReason }
        pending.clear()
      }
    }
    if (pending.size > 0) {
      yield { toolCalls: [...pending.values()], finishReason }
    }
    if (usage) yield { usage, finishReason }
  }

  async listModels(): Promise<string[]> {
    return (await probeModelEndpoint(this.config, 10_000)).models
  }

  async health(): Promise<ProviderHealth> {
    const started = Date.now()
    const probe = await probeModelEndpoint(this.config)
    return {
      providerId: this.id,
      ok: probe.ok,
      detail: probe.detail,
      latencyMs: Date.now() - started,
      checkedAt: Date.now(),
    }
  }
}

/** Native Ollama adapter (/api/chat), the zero-cost local default. */
export class OllamaProvider implements Provider {
  readonly kind = 'ollama' as const
  constructor(readonly config: ProviderConfig) {}
  get hasKey() {
    return Boolean(this.config.apiKey)
  }
  get id() {
    return this.config.id
  }
  get label() {
    return this.config.label
  }
  get baseUrl() {
    return this.config.baseUrl
  }

  async *chat(request: ChatRequest): AsyncGenerator<ChatChunk> {
    const timeoutMs = Number(this.config.headers?.__timeoutMs ?? DEFAULT_TIMEOUT_MS)
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = request.signal
      ? AbortSignal.any([request.signal, timeout])
      : timeout

    const body: Record<string, unknown> = {
      model: request.model,
      messages: request.messages.map((m) => {
        if (m.role === 'tool') {
          return { role: 'tool', content: m.content, tool_name: m.name }
        }
        if (m.images?.length) {
          // Ollama accepts raw base64 strings on the message.
          return { role: m.role, content: m.content, images: m.images.map((image) => image.base64) }
        }
        if (m.role === 'assistant' && m.tool_calls?.length) {
          return {
            role: 'assistant',
            content: m.content,
            tool_calls: m.tool_calls.map((tc) => ({
              function: {
                name: tc.function.name,
                arguments: safeJson(tc.function.arguments),
              },
            })),
          }
        }
        return { role: m.role, content: m.content }
      }),
      stream: true,
    }
    if (request.tools?.length) {
      body.tools = request.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }))
    }
    const options: Record<string, unknown> = {}
    if (request.temperature !== undefined) options.temperature = request.temperature
    if (request.maxTokens !== undefined) options.num_predict = request.maxTokens
    if (Object.keys(options).length) body.options = options

    let response: Response
    try {
      response = await fetch(joinUrl(this.baseUrl, 'api/chat'), {
        method: 'POST',
        headers: headersFor(this.config),
        body: JSON.stringify(body),
        signal,
      })
    } catch (err) {
      throw wrapFetchError(err, this.id)
    }
    await throwForStatus(response, this.id)
    if (!response.body) throw new GatewayError('Ollama returned no body', 'provider_error', false, this.id)

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let idx: number
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).trim()
          buffer = buffer.slice(idx + 1)
          if (!line) continue
          let json: any
          try {
            json = JSON.parse(line)
          } catch {
            continue
          }
          if (json.error) {
            throw new GatewayError(`Ollama: ${json.error}`, 'provider_error', false, this.id)
          }
          const message = json.message ?? {}
          if (message.content) yield { delta: String(message.content) }
          const calls: ToolCall[] = (message.tool_calls ?? []).map((tc: any) => ({
            id: tc.id ?? randomUUID(),
            type: 'function' as const,
            function: {
              name: String(tc.function?.name ?? ''),
              arguments:
                typeof tc.function?.arguments === 'string'
                  ? tc.function.arguments
                  : JSON.stringify(tc.function?.arguments ?? {}),
            },
          }))
          if (calls.length) yield { toolCalls: calls }
          if (json.done) {
            const promptTokens = Number(json.prompt_eval_count ?? 0)
            const completionTokens = Number(json.eval_count ?? 0)
            if (promptTokens || completionTokens) {
              yield {
                usage: {
                  promptTokens,
                  completionTokens,
                  totalTokens: promptTokens + completionTokens,
                },
                finishReason: json.done_reason ?? 'stop',
              }
            } else {
              yield { finishReason: json.done_reason ?? 'stop' }
            }
          }
        }
      }
    } finally {
      reader.releaseLock()
    }
  }

  async listModels(): Promise<string[]> {
    try {
      const res = await fetch(joinUrl(this.baseUrl, 'api/tags'), {
        signal: AbortSignal.timeout(8000),
      })
      if (!res.ok) return []
      const json: any = await res.json()
      return (json.models ?? []).map((m: any) => String(m.name))
    } catch {
      return []
    }
  }

  async health(): Promise<ProviderHealth> {
    const started = Date.now()
    try {
      const res = await fetch(joinUrl(this.baseUrl, 'api/version'), {
        signal: AbortSignal.timeout(5000),
      })
      if (!res.ok) {
        return {
          providerId: this.id,
          ok: false,
          detail: `HTTP ${res.status}`,
          latencyMs: Date.now() - started,
          checkedAt: Date.now(),
        }
      }
      const json: any = await res.json().catch(() => ({}))
      const models = await this.listModels()
      return {
        providerId: this.id,
        ok: true,
        detail: `Ollama ${json.version ?? 'unknown'} · ${models.length} local model(s)`,
        latencyMs: Date.now() - started,
        checkedAt: Date.now(),
      }
    } catch (err) {
      return {
        providerId: this.id,
        ok: false,
        detail:
          err instanceof Error
            ? `${err.message} — is Ollama running at ${this.baseUrl} with OLLAMA_HOST=0.0.0.0?`
            : String(err),
        latencyMs: Date.now() - started,
        checkedAt: Date.now(),
      }
    }
  }
}

/** Anthropic Messages API adapter. */
export class AnthropicProvider implements Provider {
  readonly kind = 'anthropic' as const
  constructor(readonly config: ProviderConfig) {}
  get hasKey() {
    return Boolean(this.config.apiKey)
  }
  get id() {
    return this.config.id
  }
  get label() {
    return this.config.label
  }
  get baseUrl() {
    return this.config.baseUrl
  }

  private convert(messages: ChatMessage[]): {
    system: string
    messages: unknown[]
  } {
    const system = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n')
    const out: any[] = []
    for (const m of messages) {
      if (m.role === 'system') continue
      if (m.role === 'tool') {
        out.push({
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: m.tool_call_id,
              content: m.content || '(empty)',
            },
          ],
        })
        continue
      }
      if (m.images?.length) {
        out.push({
          role: 'user',
          content: [
            ...(m.content ? [{ type: 'text', text: m.content }] : []),
            ...m.images.map((image) => ({
              type: 'image',
              source: { type: 'base64', media_type: image.mimeType, data: image.base64 },
            })),
          ],
        })
        continue
      }
      if (m.role === 'assistant' && m.tool_calls?.length) {
        const blocks: any[] = []
        if (m.content) blocks.push({ type: 'text', text: m.content })
        for (const tc of m.tool_calls) {
          blocks.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.function.name,
            input: safeJson(tc.function.arguments),
          })
        }
        out.push({ role: 'assistant', content: blocks })
        continue
      }
      out.push({ role: m.role, content: m.content })
    }
    return { system, messages: out }
  }

  async *chat(request: ChatRequest): AsyncGenerator<ChatChunk> {
    const { system, messages } = this.convert(request.messages)
    const timeout = AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout
    const body: Record<string, unknown> = {
      model: request.model,
      max_tokens: request.maxTokens ?? 4096,
      messages,
      stream: true,
    }
    if (system) body.system = system
    if (request.temperature !== undefined) body.temperature = request.temperature
    if (request.tools?.length) {
      body.tools = request.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }))
    }

    let response: Response
    try {
      response = await fetch(joinUrl(this.baseUrl, 'v1/messages'), {
        method: 'POST',
        headers: headersFor(this.config),
        body: JSON.stringify(body),
        signal,
      })
    } catch (err) {
      throw wrapFetchError(err, this.id)
    }
    await throwForStatus(response, this.id)

    const toolBlocks = new Map<number, { id: string; name: string; json: string }>()
    let promptTokens = 0
    let completionTokens = 0
    let stopReason = 'stop'

    for await (const data of parseSse(response, signal)) {
      let json: any
      try {
        json = JSON.parse(data)
      } catch {
        continue
      }
      switch (json.type) {
        case 'message_start':
          promptTokens = json.message?.usage?.input_tokens ?? 0
          break
        case 'content_block_start':
          if (json.content_block?.type === 'tool_use') {
            toolBlocks.set(json.index, {
              id: json.content_block.id,
              name: json.content_block.name,
              json: '',
            })
          }
          break
        case 'content_block_delta':
          if (json.delta?.type === 'text_delta' && json.delta.text) {
            yield { delta: String(json.delta.text) }
          }
          if (json.delta?.type === 'input_json_delta' && toolBlocks.has(json.index)) {
            toolBlocks.get(json.index)!.json += json.delta.partial_json ?? ''
          }
          break
        case 'content_block_stop':
          if (toolBlocks.has(json.index)) {
            const block = toolBlocks.get(json.index)!
            yield {
              toolCalls: [
                {
                  id: block.id,
                  type: 'function',
                  function: { name: block.name, arguments: block.json || '{}' },
                },
              ],
            }
            toolBlocks.delete(json.index)
          }
          break
        case 'message_delta':
          if (json.delta?.stop_reason) stopReason = json.delta.stop_reason
          completionTokens = json.usage?.output_tokens ?? completionTokens
          break
        default:
          break
      }
    }
    if (toolBlocks.size) {
      yield {
        toolCalls: [...toolBlocks.values()].map((b) => ({
          id: b.id,
          type: 'function' as const,
          function: { name: b.name, arguments: b.json || '{}' },
        })),
      }
    }
    yield {
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      },
      finishReason: stopReason,
    }
  }

  async listModels(): Promise<string[]> {
    return (await probeModelEndpoint(this.config, 10_000)).models
  }

  async health(): Promise<ProviderHealth> {
    const started = Date.now()
    const probe = await probeModelEndpoint(this.config)
    return {
      providerId: this.id,
      ok: probe.ok,
      detail: probe.detail,
      latencyMs: Date.now() - started,
      checkedAt: Date.now(),
    }
  }
}

/**
 * Deterministic provider used by the test suite and by `adnova doctor` when a
 * zero-dependency smoke path is needed. It never pretends to be a language
 * model: it answers from a scripted queue or a fixed echo template.
 */
export class MockProvider implements Provider {
  readonly kind = 'mock' as const
  readonly hasKey = false
  readonly baseUrl = 'mock://local'
  readonly label = 'Deterministic test model'
  private queue: Array<{ text?: string; toolCalls?: ToolCall[] }> = []
  readonly calls: ChatRequest[] = []

  constructor(readonly id = 'mock', script: Array<{ text?: string; toolCalls?: ToolCall[] }> = []) {
    this.queue = [...script]
  }

  push(item: { text?: string; toolCalls?: ToolCall[] }) {
    this.queue.push(item)
  }

  async *chat(request: ChatRequest): AsyncGenerator<ChatChunk> {
    this.calls.push(request)
    const next = this.queue.shift() ?? {
      text: request.messages.at(-1)?.content?.slice(0, 200) ?? 'ok',
    }
    if (next.text) {
      for (const chunk of next.text.match(/[\s\S]{1,24}/g) ?? []) {
        yield { delta: chunk }
      }
    }
    if (next.toolCalls?.length) yield { toolCalls: next.toolCalls }
    const promptTokens = estimateTokens(
      request.messages.map((m) => m.content).join('\n'),
    )
    const completionTokens = estimateTokens(next.text ?? '')
    yield {
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      },
      finishReason: next.toolCalls?.length ? 'tool_calls' : 'stop',
    }
  }

  async listModels(): Promise<string[]> {
    return ['mock-coder']
  }

  async health(): Promise<ProviderHealth> {
    return {
      providerId: this.id,
      ok: true,
      detail: 'Deterministic test provider (no inference)',
      latencyMs: 0,
      checkedAt: Date.now(),
    }
  }
}

export function buildProvider(config: ProviderConfig): Provider {
  switch (config.kind) {
    case 'ollama':
      return new OllamaProvider(config)
    case 'anthropic':
      return new AnthropicProvider(config)
    case 'mock':
      return new MockProvider(config.id)
    case 'openai':
    default:
      return new OpenAiCompatibleProvider(config)
  }
}

/** Loopback/private OpenAI-compatible servers do not need a dummy API key. */
export function isPrivateProviderUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase().replace(/^\[|\]$/g, '')
    if (
      host === 'localhost' ||
      host === '::1' ||
      host === '0.0.0.0' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host)
    ) {
      return true
    }
    const match = /^172\.(\d+)\./.exec(host)
    return Boolean(match && Number(match[1]) >= 16 && Number(match[1]) <= 31)
  } catch {
    return false
  }
}

/**
 * Model catalogs mix chat models with embeddings, rerankers, safety filters
 * and base-completion checkpoints. The last group cannot hold a conversation,
 * so listing them in the chat picker only produces failed runs.
 */
export function isChatModelName(name: string): boolean {
  return (
    !/(embed|embedding|rerank|ranker|classifier|classification|moderation|guard|safety|pii|gliner|detector|ocr|whisper|speech|tts|asr|stable-diffusion|flux|dall-e|clip|bge-|voyage-|text-embedding)/i.test(
      name,
    ) && !/(^|[/_-])starcoder/i.test(name)
  )
}

export function defaultModelsFor(provider: ProviderConfig): ModelInfo[] {
  const entries = provider.models?.length
    ? provider.models
    : [{ name: provider.kind === 'ollama' ? 'qwen2.5-coder:7b' : 'gpt-4o-mini' }]
  return entries.map((entry) => {
    const providerLocal =
      provider.kind === 'ollama' ||
      provider.kind === 'mock' ||
      (provider.kind === 'openai' && isPrivateProviderUrl(provider.baseUrl))
    // An explicit flag wins, so a local proxy in front of a paid upstream can
    // still be priced instead of being treated as free inference.
    const local = entry.local ?? providerLocal
    return {
      id: `${provider.id}:${entry.name}`,
      providerId: provider.id,
      name: entry.name,
      label: entry.label ?? `${entry.name} (${provider.label})`,
      // Context size follows the endpoint, not the billing flag: a cloud
      // provider marked "free" (a free tier) still has a large cloud window.
      contextWindow: entry.contextWindow ?? (providerLocal ? 32768 : 128000),
      inputPerMTokens: entry.inputPerMTokens ?? 0,
      outputPerMTokens: entry.outputPerMTokens ?? 0,
      local,
      supportsTools: entry.supportsTools ?? true,
      supportsVision: entry.supportsVision ?? modelSupportsVision(entry.name),
      note:
        entry.note ??
        (providerLocal
          ? 'Local inference — no per-token cost'
          : local
            ? 'Free endpoint — no per-token cost'
            : 'Paid provider — disabled until a spending limit is set'),
    }
  })
}

/**
 * Known image-capable model families. Kept conservative: a false positive would
 * send an image to a model that rejects it, so only families that document
 * image input are listed.
 */
const VISION_MODEL_PATTERN =
  /(gpt-4o|gpt-4\.1|gpt-4-turbo|claude-3|claude-sonnet-4|claude-opus-4|gemini|llava|vision|qwen\d?(\.\d)?-vl|gemma3|pixtral|minicpm-v|internvl)/i

export function modelSupportsVision(name: string): boolean {
  return VISION_MODEL_PATTERN.test(name)
}

function safeJson(input: string): unknown {
  try {
    return JSON.parse(input)
  } catch {
    return {}
  }
}

function wrapFetchError(err: unknown, providerId: string): GatewayError {
  if (err instanceof GatewayError) return err
  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
    return new GatewayError(
      `${providerId}: request timed out or was cancelled`,
      err.name === 'TimeoutError' ? 'timeout' : 'aborted',
      err.name === 'TimeoutError',
      providerId,
    )
  }
  const message = err instanceof Error ? err.message : String(err)
  const code = (err as { code?: string } | null)?.code
  // A refused or unresolvable endpoint will not recover on retry; fail fast so
  // the user sees "Ollama is not running" instead of a minute of backoff.
  const unreachable =
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    /ECONNREFUSED|ENOTFOUND|unable to connect/i.test(message)
  return new GatewayError(
    unreachable
      ? `${providerId}: cannot reach ${providerId} at its configured URL. Is the service running? (${message})`
      : `${providerId}: ${message}`,
    'provider_error',
    !unreachable,
    providerId,
  )
}
