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
 * Spend guard. The default limit is zero, so any model with a non-zero
 * price is refused until an owner explicitly sets a budget.
 */
export function assertWithinSpendLimit(options: {
  spentUsd: number
  limitUsd: number
  model: ModelInfo
  projectedUsd?: number
}): void {
  const { spentUsd, limitUsd, model, projectedUsd = 0 } = options
  const allowance = Math.max(0, limitUsd)
  const free = model.inputPerMTokens === 0 && model.outputPerMTokens === 0
  if (free) return
  if (allowance <= 0) {
    throw new Error(
      `Model "${model.id}" is a paid model and the spending limit is £0. ` +
        'Set ADNOVA_SPEND_LIMIT_USD (or a plan budget) to authorise paid inference.',
    )
  }
  if (spentUsd + projectedUsd > allowance) {
    throw new Error(
      `Spending limit reached: $${spentUsd.toFixed(4)} spent of $${allowance.toFixed(2)}. ` +
        `Refusing to call paid model "${model.id}".`,
    )
  }
}
