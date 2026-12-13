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
  messages: Array<{ content: string; role: string; tool_calls?: unknown[] }>,
): number {
  return messages.reduce(
    (sum, m) =>
      sum +
      estimateTokens(m.content) +
      // Tool arguments can carry an entire file, so they are not negligible.
      (m.tool_calls?.length ? estimateTokens(JSON.stringify(m.tool_calls)) : 0) +
      4,
    0,
  )
}

/**
 * Tool schemas are sent with every request and routinely cost 1–4k tokens.
 * Ignoring them made the old context guard under-count badly, so they are part
 * of the request estimate now.
 */
export function estimateToolsTokens(tools?: unknown[]): number {
  if (!tools?.length) return 0
  return tools.reduce<number>((sum, tool) => sum + estimateTokens(JSON.stringify(tool)) + 8, 0)
}

/** Full request size: conversation plus the tool schema block. */
export function estimateRequestTokens(
  messages: Array<{ content: string; role: string; tool_calls?: unknown[] }>,
  tools?: unknown[],
): number {
  return estimateMessagesTokens(messages) + estimateToolsTokens(tools)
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
 * Spend guard. Local models are always allowed; a paid model with no input or
 * output price is refused because its cost would record as $0. A priced model
 * is authorised by a provider key or a positive spending limit, and a positive
 * limit is always enforced whether or not a key is present.
 */
/** Paid models need both prices so their cost reaches the ledger and budgets. */
export function assertModelPriced(model: ModelInfo): void {
  if (model.local) return
  if (model.inputPerMTokens <= 0 || model.outputPerMTokens <= 0) {
    throw new Error(
      `Model "${model.id}" is an enabled paid model with no price configured, so its cost would record as $0 and bypass budgets. ` +
        'Set its input and output price under Administration before using it.',
    )
  }
}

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
  if (model.local) return
  assertModelPriced(model)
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
