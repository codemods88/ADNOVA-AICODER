import { join, resolve } from 'node:path'
import type { ModelInfo, ProviderConfig } from './types'
import { defaultModelsFor } from './providers'

export interface AppConfig {
  dataDir: string
  host: string
  port: number
  publicUrl: string
  spendLimitUsd: number
  /** Per-user budget percentage at which paid calls switch to a free model. */
  budgetSoftLimitPercent: number
  allowRegistration: boolean
  requireEmailDomain?: string
  adsEnabled: boolean
  sessionTtlHours: number
  maxConcurrentRuns: number
  sandboxMode: 'local' | 'docker'
  defaultModel?: string
  bootstrapAdmin?: { email: string; password: string }
  trustedOrigins: string[]
<<<<<<< HEAD
  /** Trust `X-Forwarded-For`/`X-Real-IP`; enable only behind a reverse proxy. */
  trustProxy: boolean
=======
>>>>>>> origin/main
  /** GitHub REST base, overridable so tests can use a local fake. */
  githubApiBase: string
}

function softLimitPercent(raw: string | undefined): number {
  const value = Number(raw ?? 95)
  return Number.isFinite(value) && value > 0 && value <= 100 ? value : 95
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const dataDir = resolve(env.ADNOVA_DATA_DIR ?? join(process.cwd(), '.adnova'))
  const port = Number(env.PORT ?? 4310)
  return {
    dataDir,
    host: env.HOST ?? '0.0.0.0',
    port,
    publicUrl: env.ADNOVA_PUBLIC_URL ?? `http://localhost:${port}`,
    spendLimitUsd: Number(env.ADNOVA_SPEND_LIMIT_USD ?? 0),
    budgetSoftLimitPercent: softLimitPercent(env.ADNOVA_BUDGET_SOFT_LIMIT_PERCENT),
    allowRegistration: env.ADNOVA_ALLOW_REGISTRATION
      ? env.ADNOVA_ALLOW_REGISTRATION === '1'
      : true,
    requireEmailDomain: env.ADNOVA_REQUIRE_EMAIL_DOMAIN || undefined,
    adsEnabled: env.ADNOVA_ADS_ENABLED === '1',
    sessionTtlHours: Number(env.ADNOVA_SESSION_TTL_HOURS ?? 24 * 14),
    maxConcurrentRuns: Number(env.ADNOVA_MAX_CONCURRENT_RUNS ?? 2),
    sandboxMode: env.ADNOVA_SANDBOX === 'docker' ? 'docker' : 'local',
    defaultModel: env.ADNOVA_DEFAULT_MODEL || undefined,
    bootstrapAdmin:
      env.ADNOVA_ADMIN_EMAIL && env.ADNOVA_ADMIN_PASSWORD
        ? { email: env.ADNOVA_ADMIN_EMAIL, password: env.ADNOVA_ADMIN_PASSWORD }
        : undefined,
    githubApiBase: (env.ADNOVA_GITHUB_API_BASE ?? 'https://api.github.com').replace(/\/+$/, ''),
    trustedOrigins: (env.ADNOVA_TRUSTED_ORIGINS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
<<<<<<< HEAD
    trustProxy: env.ADNOVA_TRUST_PROXY === '1',
=======
>>>>>>> origin/main
  }
}

const KNOWN_PRICES: Record<string, { input: number; output: number; context: number }> = {
  'gpt-4o-mini': { input: 0.15, output: 0.6, context: 128000 },
  'gpt-4o': { input: 2.5, output: 10, context: 128000 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6, context: 1000000 },
  'claude-3-5-haiku-latest': { input: 0.8, output: 4, context: 200000 },
  'claude-sonnet-4-5': { input: 3, output: 15, context: 200000 },
  'deepseek-chat': { input: 0.27, output: 1.1, context: 64000 },
  'qwen2.5-coder:7b': { input: 0, output: 0, context: 32768 },
}

const OLLAMA_FALLBACK_MODELS = [
  'qwen2.5-coder:7b',
  'qwen2.5-coder:14b',
  'qwen2.5-coder:32b',
  'llama3.1:8b',
  'nomic-embed-text',
]

/** Provider definitions seeded from the environment on first start. */
export function seedProviderConfigs(
  env: Record<string, string | undefined> = process.env,
): Array<{ config: ProviderConfig; models: ModelInfo[] }> {
  const out: Array<{ config: ProviderConfig; models: ModelInfo[] }> = []

  const ollamaUrl = env.OLLAMA_URL ?? env.ADNOVA_OLLAMA_URL ?? 'http://127.0.0.1:11434'
  const ollamaModels = (env.OLLAMA_MODELS ?? OLLAMA_FALLBACK_MODELS.join(','))
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean)
  const ollamaConfig: ProviderConfig = {
    id: 'ollama',
    kind: 'ollama',
    label: 'Ollama (local)',
    baseUrl: ollamaUrl,
    enabled: true,
    models: ollamaModels.map((name) => ({
      name,
      label: `${name} · local`,
      contextWindow: KNOWN_PRICES[name]?.context ?? 32768,
      inputPerMTokens: 0,
      outputPerMTokens: 0,
    })),
  }
  out.push({ config: ollamaConfig, models: defaultModelsFor(ollamaConfig) })

  if (env.OPENAI_API_KEY || env.ADNOVA_OPENAI_API_KEY) {
    const models = (env.OPENAI_MODELS ?? 'gpt-4o-mini')
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean)
    const config: ProviderConfig = {
      id: 'openai',
      kind: 'openai',
      label: 'OpenAI-compatible',
      baseUrl: env.OPENAI_BASE_URL ?? env.ADNOVA_OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
      apiKey: env.OPENAI_API_KEY ?? env.ADNOVA_OPENAI_API_KEY,
      enabled: true,
      models: models.map((name) => ({
        name,
        contextWindow: KNOWN_PRICES[name]?.context ?? 128000,
        inputPerMTokens: KNOWN_PRICES[name]?.input ?? 1,
        outputPerMTokens: KNOWN_PRICES[name]?.output ?? 3,
      })),
    }
    out.push({ config, models: defaultModelsFor(config) })
  }

  if (env.ANTHROPIC_API_KEY || env.ADNOVA_ANTHROPIC_API_KEY) {
    const models = (env.ANTHROPIC_MODELS ?? 'claude-3-5-haiku-latest')
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean)
    const config: ProviderConfig = {
      id: 'anthropic',
      kind: 'anthropic',
      label: 'Anthropic',
      baseUrl: env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com',
      apiKey: env.ANTHROPIC_API_KEY ?? env.ADNOVA_ANTHROPIC_API_KEY,
      enabled: true,
      models: models.map((name) => ({
        name,
        contextWindow: KNOWN_PRICES[name]?.context ?? 200000,
        inputPerMTokens: KNOWN_PRICES[name]?.input ?? 3,
        outputPerMTokens: KNOWN_PRICES[name]?.output ?? 15,
      })),
    }
    out.push({ config, models: defaultModelsFor(config) })
  }

  if (env.ADNOVA_MOCK_PROVIDER === '1') {
    const config: ProviderConfig = {
      id: 'mock',
      kind: 'mock',
      label: 'Deterministic test model',
      baseUrl: 'mock://local',
      enabled: true,
      models: [{ name: 'mock-coder', label: 'mock-coder (no inference)' }],
    }
    out.push({ config, models: defaultModelsFor(config) })
  }

  return out
}
