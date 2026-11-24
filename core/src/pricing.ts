import type { ModelInfo, TokenUsage } from './types'

/**
 * Rough token estimate used when a provider does not report usage.
 * ~4 characters per token is the usual English/code approximation.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0
  return Math.max(1, Math.ceil(text.length / 4))
}

export function estimateMessagesTokens(
  messages: Array<{ content: string; role: string }>,
): number {
  return messages.reduce((sum, m) => sum + estimateTokens(m.content) + 4, 0)
}

/** Paid models with no usable price record $0 spend and bypass every budget. */
export function unpricedPaidModels(models: ModelInfo[]): ModelInfo[] {
  return models.filter(
    (model) => !model.local && (model.inputPerMTokens <= 0 || model.outputPerMTokens <= 0),
  )
}

export function usageCost(model: ModelInfo, usage: TokenUsage): number {
  const input = (usage.promptTokens / 1_000_000) * model.inputPerMTokens
  const output = (usage.completionTokens / 1_000_000) * model.outputPerMTokens
  return input + output
}

export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  }
}

export const EMPTY_USAGE: TokenUsage = {
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
}

/**
 * Spend guard. A paid model is authorised either by an API key attached to its
 * provider (an explicit owner action) or by a positive spending limit. When a
 * limit is set it is always enforced, whether or not a key is present.
 */
export function assertWithinSpendLimit(options: {
  spentUsd: number
  limitUsd: number
  model: ModelInfo
  projectedUsd?: number
  /** True when the model's provider has an API key attached. */
  providerKeyPresent?: boolean
}): void {
  const { spentUsd, limitUsd, model, projectedUsd = 0, providerKeyPresent = false } = options
  const allowance = Math.max(0, limitUsd)
  const free = model.inputPerMTokens === 0 && model.outputPerMTokens === 0
  if (free) return
  if (allowance <= 0 && !providerKeyPresent) {
    throw new Error(
      `Model "${model.id}" is a paid cloud model and provider "${model.providerId}" has no API key. ` +
        'Add a key under Settings → Providers, or set ADNOVA_SPEND_LIMIT_USD to authorise paid inference.',
    )
  }
  if (allowance > 0 && spentUsd + projectedUsd > allowance) {
    throw new Error(
      `Spending limit reached: $${spentUsd.toFixed(4)} spent of $${allowance.toFixed(2)}. ` +
        `Refusing to call paid model "${model.id}".`,
    )
  }
}
