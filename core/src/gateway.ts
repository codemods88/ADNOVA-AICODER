import type {
  ChatChunk,
  ChatMessage,
  ModelInfo,
  Provider,
  ProviderHealth,
  TokenUsage,
  ToolCall,
  ToolDefinition,
} from './types'
import { GatewayError } from './types'
import {
  EMPTY_USAGE,
  addUsage,
  assertModelPriced,
  assertWithinSpendLimit,
  estimateRequestTokens,
  usageCost,
} from './pricing'

export interface UsageRecord {
  modelId: string
  providerId: string
  usage: TokenUsage
  costUsd: number
  at: number
}

export const DEFAULT_SOFT_BUDGET_LIMIT_PERCENT = 95

export interface BudgetSnapshot {
  limitUsd: number
  spentUsd: number
  dailyLimitUsd?: number
  dailySpentUsd?: number
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export interface BudgetBlockRecord {
  userId?: string
  /** The run whose model call was refused, when known. */
  runId?: string
  window: 'daily' | 'monthly'
  modelId: string
  limitUsd: number
  spentUsd: number
}

export interface GatewayRequest {
  model?: string
  messages: ChatMessage[]
  tools?: ToolDefinition[]
  temperature?: number
  maxTokens?: number
  signal?: AbortSignal
  /** Enables the per-user budget check; the gateway resolves it per call. */
  userId?: string
  /** The agent run making the call, recorded when a budget refuses it. */
  runId?: string
  /** Falls back to this allowance when the user resolver returns nothing. */
  budget?: BudgetSnapshot
  /** Forces the model to call at least one tool when work is pending. */
  toolChoice?: 'auto' | 'required'
}

export interface GatewayOptions {
  models: ModelInfo[]
  providers: Provider[]
  /** Models tried in order when the preferred model fails. */
  fallbacks?: Record<string, string[]>
  defaultModel?: string
  spendLimitUsd?: number
  spentUsd?: () => number
  onUsage?: (record: UsageRecord) => void | Promise<void>
  /** Resolves the current allowance for a user/model before every model call. */
  budgetFor?: (userId: string, modelId?: string) => BudgetSnapshot | undefined
  /** Restricts personal providers to their owner, including fallback models. */
  modelAllowedForUser?: (model: ModelInfo, userId: string) => boolean
  /** Resolves the current allowance for a user before every model call. */
  /** Percentage of a budget at which paid calls switch to a free model (default 95). */
  softLimitPercent?: number
  /** Called when a budget refuses a model call, so the deployment can record it. */
  onBlocked?: (record: BudgetBlockRecord) => void
  maxRetries?: number
  retryDelayMs?: number
  /** Optional override of sleep, used by tests. */
  sleep?: (ms: number) => Promise<void>
}

export interface StreamResult {
  text: string
  toolCalls: ToolCall[]
  usage: TokenUsage
  modelId: string
  costUsd: number
  finishReason?: string
}

const DEFAULT_RETRY_DELAY = 400

export class ModelGateway {
  private models: ModelInfo[]
  private providers: Map<string, Provider>
  private healthCache = new Map<string, ProviderHealth>()
  private readonly options: GatewayOptions

  constructor(options: GatewayOptions) {
    this.options = options
    this.models = [...options.models]
    this.providers = new Map(options.providers.map((p) => [p.id, p]))
  }

  get defaultModel(): string | undefined {
    return this.options.defaultModel ?? this.models[0]?.id
  }

  listModels(): ModelInfo[] {
    return this.models
  }

  getModel(modelId?: string): ModelInfo {
    const id = modelId ?? this.defaultModel
    const model = this.models.find((m) => m.id === id)
    if (!model) {
      throw new GatewayError(
        `Unknown model "${id}". Available: ${this.models.map((m) => m.id).join(', ') || '(none configured)'}`,
        'no_provider',
      )
    }
    return model
  }

  providerFor(model: ModelInfo): Provider {
    const provider = this.providers.get(model.providerId)
    if (!provider) {
      throw new GatewayError(
        `Provider "${model.providerId}" for model "${model.id}" is not configured`,
        'no_provider',
      )
    }
    return provider
  }

  /** Candidate chain: preferred model, then its configured fallbacks. */
  private chain(modelId?: string): ModelInfo[] {
    const first = this.getModel(modelId)
    const chain = [first]
    for (const nextId of this.options.fallbacks?.[first.id] ?? []) {
      const next = this.models.find((m) => m.id === nextId)
      if (next && !chain.some((c) => c.id === next.id)) chain.push(next)
    }
    return chain
  }

  /**
   * Once a budget crosses the soft threshold, paid calls continue on a free
   * model instead of being killed; with no free model the normal chain (and
   * eventually the hard stop) applies.
   */
  private softLandingCandidates(requested: ModelInfo): ModelInfo[] {
    if (requested.local) return [requested]
    const free = this.models.filter(
      (model) => model.local && model.supportsTools && model.id !== requested.id,
    )
    if (!free.length) return this.chain(requested.id)
    return [...free].sort((a, b) => b.contextWindow - a.contextWindow).slice(0, 3)
  }

  private resolveBudget(request: GatewayRequest): BudgetSnapshot | undefined {
    const resolved = request.userId
      ? this.options.budgetFor?.(request.userId, request.model ?? this.defaultModel)
      : undefined
    const fallback = request.budget
    if (!resolved) return fallback
    if (!fallback) return resolved
    // The ledger records spend when a run ends; a caller that tracks its own
    // in-flight cost can report more than the ledger. Use the higher figure so
    // soft landing and the hard stop see spend the moment it happens.
    return {
      ...resolved,
      spentUsd: Math.max(resolved.spentUsd, fallback.spentUsd),
      dailySpentUsd:
        (resolved.dailyLimitUsd ?? 0) > 0 || (fallback.dailyLimitUsd ?? 0) > 0
          ? Math.max(resolved.dailySpentUsd ?? 0, fallback.dailySpentUsd ?? 0)
          : undefined,
    }
  }

  /** Highest share of either window already spent, as a percentage. */
  private budgetShare(budget?: BudgetSnapshot): number {
    if (!budget) return 0
    const monthly = budget.limitUsd > 0 ? budget.spentUsd / budget.limitUsd : 0
    const daily =
      (budget.dailyLimitUsd ?? 0) > 0
        ? (budget.dailySpentUsd ?? 0) / (budget.dailyLimitUsd ?? 1)
        : 0
    return Math.max(monthly, daily) * 100
  }

  /** Refuses a paid call when either budget window is exhausted. */
  private assertBudget(
    model: ModelInfo,
    request: GatewayRequest,
    budget: BudgetSnapshot | undefined,
    providerKeyPresent: boolean,
  ): void {
    // Refuse before the budget wording wraps this configuration error.
    try {
      assertModelPriced(model)
    } catch (err) {
      throw new GatewayError(errorMessage(err), 'spend_limit')
    }
    if (budget?.dailyLimitUsd) {
      const spentUsd = budget.dailySpentUsd ?? 0
      try {
        assertWithinSpendLimit({
          spentUsd,
          limitUsd: budget.dailyLimitUsd,
          model,
          providerKeyPresent,
        })
      } catch (err) {
        this.options.onBlocked?.({
          userId: request.userId,
          runId: request.runId,
          window: 'daily',
          modelId: model.id,
          limitUsd: budget.dailyLimitUsd,
          spentUsd,
        })
        throw new GatewayError(
          `${errorMessage(err)} This is the daily burst limit for this account; it resets at midnight UTC.`,
          'spend_limit',
        )
      }
    }

    const spentUsd = budget?.spentUsd ?? this.options.spentUsd?.() ?? 0
    try {
      assertWithinSpendLimit({
        spentUsd,
        limitUsd: budget?.limitUsd ?? this.options.spendLimitUsd ?? 0,
        model,
        providerKeyPresent,
      })
    } catch (err) {
      if (budget) {
        this.options.onBlocked?.({
          userId: request.userId,
          runId: request.runId,
          window: 'monthly',
          modelId: model.id,
          limitUsd: budget.limitUsd,
          spentUsd: budget.spentUsd,
        })
      }
      throw new GatewayError(
        budget
          ? `${errorMessage(err)} This is the monthly allotment for this account; it resets at the start of next month (UTC).`
          : errorMessage(err),
        'spend_limit',
      )
    }
  }

  /**
   * Streams a completion, retrying transient failures and falling back along
   * the configured chain. Yields chunks plus a final synthetic usage chunk.
   */
  async *stream(
    request: GatewayRequest,
  ): AsyncGenerator<ChatChunk & { modelId?: string; costUsd?: number }> {
    const requested = this.getModel(request.model)
    const accessible = (model: ModelInfo) =>
      !request.userId || (this.options.modelAllowedForUser?.(model, request.userId) ?? true)
    if (!accessible(requested)) {
      throw new GatewayError(
        `Model "${requested.id}" belongs to another user's personal provider.`,
        'no_provider',
      )
    }
    const budget = this.resolveBudget(request)
    const softPercent = this.options.softLimitPercent ?? DEFAULT_SOFT_BUDGET_LIMIT_PERCENT
    const chain = (
      this.budgetShare(budget) >= softPercent
        ? this.softLandingCandidates(requested)
        : this.chain(request.model)
    ).filter(accessible)
    const primary = chain[0] ?? requested
    // The requested model is always tried first. Fallbacks whose provider is
    // known to be down are skipped so a dead endpoint cannot mask the real
    // failure of the model the user actually picked.
    const tried = new Set<string>()
    const queue: ModelInfo[] = []
    for (const model of chain) {
      if (tried.has(model.id)) continue
      if (model.id !== primary.id) {
        const health = this.healthCache.get(model.providerId)
        if (health && !health.ok) continue
      }
      tried.add(model.id)
      queue.push(model)
    }
    if (!queue.length) {
      throw new GatewayError('No accessible model is available for this user.', 'no_provider')
    }

    const maxTokens = request.maxTokens ?? 4096
    const estimated = estimateRequestTokens(request.messages, request.tools)
    const failures: Array<{ model: ModelInfo; error: GatewayError }> = []
    let expandedForOverflow = false

    /** Adds other configured models that fit the conversation after an overflow. */
    const addLargerWindowCandidates = () => {
      if (expandedForOverflow) return
      expandedForOverflow = true
      const needed = estimated + maxTokens
      const extras = this.models
        .filter((model) => {
          if (tried.has(model.id) || !accessible(model) || !model.supportsTools) return false
          if (model.contextWindow < needed + Math.ceil(needed * 0.05)) return false
          const health = this.healthCache.get(model.providerId)
          return !health || health.ok
        })
        .sort((a, b) => a.contextWindow - b.contextWindow)
        .slice(0, 3)
      for (const extra of extras) {
        tried.add(extra.id)
        queue.push(extra)
      }
    }

    for (let index = 0; index < queue.length; index++) {
      const model = queue[index]!
      let provider: Provider
      try {
        provider = this.providerFor(model)
      } catch (err) {
        // A fallback pointing at a removed provider must not kill the chain.
        const gatewayError =
          err instanceof GatewayError ? err : new GatewayError(String(err), 'no_provider')
        if (model.id === primary.id) throw gatewayError
        failures.push({ model, error: gatewayError })
        continue
      }
      try {
        this.assertBudget(model, request, budget, provider.hasKey)
      } catch (err) {
        const gatewayError =
          err instanceof GatewayError
            ? err
            : new GatewayError(err instanceof Error ? err.message : String(err), 'spend_limit')
        // A budget/config problem on a fallback must not kill the primary path.
        if (model.id === primary.id || gatewayError.code === 'aborted') throw gatewayError
        failures.push({ model, error: gatewayError })
        continue
      }

      if (estimated + maxTokens > model.contextWindow) {
        failures.push({
          model,
          error: new GatewayError(
            `Conversation needs ~${estimated + maxTokens} tokens but ${model.id} has a ${model.contextWindow} token window.`,
            'context_overflow',
          ),
        })
        addLargerWindowCandidates()
        continue
      }

      const retries = this.options.maxRetries ?? 2
      for (let attempt = 0; attempt <= retries; attempt++) {
        let usage: TokenUsage = EMPTY_USAGE
        try {
          for await (const chunk of provider.chat({
            model: model.name,
            messages: request.messages,
            tools: request.tools,
            temperature: request.temperature,
            maxTokens,
            signal: request.signal,
          })) {
            if (chunk.usage) usage = addUsage(usage, chunk.usage)
            yield { ...chunk, modelId: model.id }
          }
          if (usage.totalTokens === 0) {
            usage = {
              promptTokens: estimated,
              completionTokens: 0,
              totalTokens: estimated,
            }
          }
          const costUsd = usageCost(model, usage)
          await this.options.onUsage?.({
            modelId: model.id,
            providerId: model.providerId,
            usage,
            costUsd,
            at: Date.now(),
          })
          yield { usage, modelId: model.id, costUsd }
          this.healthCache.set(provider.id, {
            providerId: provider.id,
            ok: true,
            detail: 'Last request succeeded',
            checkedAt: Date.now(),
          })
          return
        } catch (err) {
          if (request.signal?.aborted) {
            throw new GatewayError('Request cancelled', 'aborted', false, provider.id)
          }
          const gatewayError =
            err instanceof GatewayError
              ? err
              : new GatewayError(
                  err instanceof Error ? err.message : String(err),
                  'provider_error',
                  true,
                  provider.id,
                )
          if (gatewayError.code === 'aborted') throw gatewayError
          if (gatewayError.code === 'spend_limit' && model.id === primary.id) throw gatewayError
          if (attempt < retries && gatewayError.retryable) {
            const backoff =
              (this.options.retryDelayMs ?? DEFAULT_RETRY_DELAY) * Math.pow(2, attempt)
            await (this.options.sleep ?? defaultSleep)(backoff)
            continue
          }
          this.healthCache.set(provider.id, {
            providerId: provider.id,
            ok: false,
            detail: gatewayError.message.slice(0, 300),
            checkedAt: Date.now(),
          })
          failures.push({ model, error: gatewayError })
          if (gatewayError.code === 'context_overflow') addLargerWindowCandidates()
          break
        }
      }
    }

    if (!failures.length) {
      throw new GatewayError('All model candidates failed', 'provider_error')
    }
    const primaryFailure = failures.find((failure) => failure.model.id === primary.id) ?? failures[0]!
    // Surface the requested model's error. Reporting only the last fallback
    // (often a dead local server) hid the real cause from the user.
    if (failures.length === 1) throw primaryFailure.error
    const details = failures
      .filter((failure) => failure !== primaryFailure)
      .map((failure) => `${failure.model.id}: ${failure.error.message.split('\n')[0]!.slice(0, 300)}`)
    throw new GatewayError(
      `${primaryFailure.error.message}\n\nFallback models also failed:\n- ${details.join('\n- ')}`,
      primaryFailure.error.code,
      false,
      primaryFailure.error.providerId,
    )
  }

  /** Convenience wrapper that collects a stream into a single result. */
  async complete(request: GatewayRequest): Promise<StreamResult> {
    let text = ''
    let toolCalls: ToolCall[] = []
    let usage: TokenUsage = EMPTY_USAGE
    let modelId = this.getModel(request.model).id
    let costUsd = 0
    let finishReason: string | undefined
    for await (const chunk of this.stream(request)) {
      if (chunk.delta) text += chunk.delta
      if (chunk.toolCalls?.length) toolCalls = [...toolCalls, ...chunk.toolCalls]
      if (chunk.usage) usage = chunk.usage
      if (chunk.modelId) modelId = chunk.modelId
      if (chunk.costUsd !== undefined) costUsd = chunk.costUsd
      if (chunk.finishReason) finishReason = chunk.finishReason
    }
    return { text, toolCalls, usage, modelId, costUsd, finishReason }
  }

  async health(force = false): Promise<ProviderHealth[]> {
    const out: ProviderHealth[] = []
    for (const provider of this.providers.values()) {
      const cached = this.healthCache.get(provider.id)
      if (!force && cached && Date.now() - cached.checkedAt < 15_000) {
        out.push(cached)
        continue
      }
      const health = await provider.health()
      this.healthCache.set(provider.id, health)
      out.push(health)
    }
    return out
  }

  /**
   * Replaces every provider and model in place so long-lived holders (the
   * orchestrator) keep a stable gateway reference when settings change.
   */
  replaceAll(providers: Provider[], models: ModelInfo[], defaultModel?: string): void {
    this.providers = new Map(providers.map((p) => [p.id, p]))
    this.models = [...models]
    this.healthCache.clear()
    if (defaultModel) this.options.defaultModel = defaultModel
    else if (!models.some((m) => m.id === this.options.defaultModel)) {
      this.options.defaultModel = models[0]?.id
    }
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
