import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join, normalize, sep } from 'node:path'
import {
  AgentOrchestrator,
  EventBus,
  ModelGateway,
  SecretBox,
  buildProvider,
  defaultModelsFor,
  isChatModelName,
  isPrivateProviderUrl,
  loadConfig,
  seedProviderConfigs,
  type AgentEvent,
  type ModelInfo,
  type ProviderConfig,
} from '@adnova/core'
import { Db } from './db'
import {
  insertArtifact,
  listProjectData,
  readProjectData,
  validateArtifact,
} from './artifacts'
import { AuthService, parseCookies, SESSION_COOKIE } from './auth'
import { scrubEnv } from '@adnova/core'
import { assertNoSymlinkEscape } from '@adnova/core'
import { WorkspaceManager } from './workspace'
import { GitService } from './git'
import {
  PreviewManager,
  attachPreviewUpstream,
  closePreviewUpstream,
  forwardPreviewMessage,
} from './preview'
import { TerminalManager } from './terminal'
import { capturePage } from './browser'
import { ProjectSecrets } from './project-secrets'
import { PreviewBaselines } from './baselines'
import { RunReviews } from './review'
import { WorkspaceMemory } from './memory'
import { ScreenshotStore } from './screenshots'

/** Above this the capture stays a file/URL instead of going into the prompt. */
const MAX_ATTACHED_IMAGE_BYTES = 1_500_000
import { deleteUserAccount } from './admin'
import { UsageLedger } from './usage'
import { createRoutes } from './routes'
import { clientIp, errorResponse, json, readJson } from './http'
import type { App, SseSink } from './app'

const config = loadConfig()
// The desktop shell points this at its bundled assets; the server falls back to
// the workspace build so `bun run server` works from a checkout.
const WEB_DIST = process.env.ADNOVA_WEB_DIST || join(import.meta.dir, '..', '..', 'web', 'dist')

async function main() {
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 })

  const db = new Db(join(config.dataDir, 'adnova.db'))
  const auth = new AuthService(db, {
    sessionTtlHours: config.sessionTtlHours,
    allowRegistration: config.allowRegistration,
  })
  const secretBox = new SecretBox(process.env.ADNOVA_SECRET_KEY, join(config.dataDir, 'secret.key'))
  const secrets = new ProjectSecrets(db, secretBox)
  const screenshots = new ScreenshotStore(join(config.dataDir, 'screenshots'))
  const reviews = new RunReviews(join(config.dataDir, 'reviews'))
  const baselines = new PreviewBaselines(join(config.dataDir, 'baselines'))
  void reviews.prune()
  const projectSecrets = (projectId: string) => secrets.values(projectId)
  const workspaces = new WorkspaceManager(config.dataDir, {
    sandboxMode: config.sandboxMode,
    dockerImage: process.env.ADNOVA_DOCKER_IMAGE,
    secrets: projectSecrets,
  })
  const git = new GitService(workspaces)
  const memories = new WorkspaceMemory(
    (projectId) => workspaces.rootFor(projectId).root,
    (projectId) => join(config.dataDir, '.adnova', 'memory', projectId),
  )
  const previews = new PreviewManager(workspaces, { secrets: projectSecrets })
  const terminals = new TerminalManager(workspaces, { secrets: projectSecrets })
  const usage = new UsageLedger(db)
  const bus = new EventBus()
  usage.releaseReservationsOnFinish(bus)

  // ---- providers ----
  const subscribers = new Map<string, Set<SseSink>>()

  const budgetSnapshotFor = (userId: string, modelId?: string) => {
    const provider = modelId
      ? providerCache.find((entry) => entry.models.some((model) => model.id === modelId))
      : undefined
    if (provider?.ownerId === userId) {
      // Personal keys use the user's independent limits. Returning a zero
      // allowance also keeps an admin's shared global cap off personal keys.
      const budget = usage.personalBudgetFor(userId)
      return {
        limitUsd: budget.limitUsd,
        spentUsd: budget.spentUsd,
        dailyLimitUsd: budget.dailyLimitUsd,
        dailySpentUsd: budget.spentTodayUsd,
      }
    }
    const budget = usage.budgetFor(userId)
    if (budget.limitUsd <= 0 && budget.dailyLimitUsd <= 0) return undefined
    return {
      limitUsd: budget.limitUsd,
      spentUsd: budget.spentUsd,
      dailyLimitUsd: budget.dailyLimitUsd,
      dailySpentUsd: budget.spentTodayUsd,
    }
  }

  let gateway: ModelGateway = new ModelGateway({
    models: [],
    providers: [],
    spendLimitUsd: config.spendLimitUsd,
    spentUsd: () => usage.spentUsd,
    softLimitPercent: config.budgetSoftLimitPercent,
    // Every paid call, including planning and future tools, resolves its budget here.
    budgetFor: budgetSnapshotFor,
    modelAllowedForUser: (model, userId) => {
      const provider = providerCache.find((entry) => entry.config.id === model.providerId)
      return Boolean(provider && (!provider.ownerId || provider.ownerId === userId))
    },
    onBlocked: (block) => usage.recordBlock(block),
  })
  type CachedProvider = { config: ProviderConfig; models: ModelInfo[]; ownerId: string | null }
  let providerCache: CachedProvider[] = []

  function applyProviders(): void {
    const models = providerCache.flatMap((p) => p.models)
    const providers = providerCache.map((p) => buildProvider(p.config))
    const fallbacks: Record<string, string[]> = {}
    // Admin-configured global fallback model: every other model falls back to
    // it first when its provider fails.
    const configuredFallback = db
      .get<{ value: string }>('SELECT value FROM settings WHERE key = ?', 'fallback_model')?.value
    const toolsModels = models.filter((model) => model.supportsTools)
    for (const model of models) {
      const chain: string[] = []
      const push = (id?: string) => {
        if (id && id !== model.id && !chain.includes(id)) chain.push(id)
      }
      push(configuredFallback)
      // Same provider first: same account, same price, usually the closest
      // match. Two is enough: a provider-wide outage should move on quickly.
      for (const alt of toolsModels
        .filter((entry) => entry.providerId === model.providerId)
        .sort((a, b) => b.contextWindow - a.contextWindow)
        .slice(0, 2)) {
        push(alt.id)
      }
      // Then one model per other provider, free local endpoints first, and the
      // largest window of each. Without this a single dead provider took the
      // whole run down even though a healthy one was configured.
      const othersByProvider = new Map<string, ModelInfo[]>()
      for (const alt of toolsModels) {
        if (alt.id === model.id || alt.providerId === model.providerId) continue
        const list = othersByProvider.get(alt.providerId) ?? []
        list.push(alt)
        othersByProvider.set(alt.providerId, list)
      }
      const providerOrder = [...othersByProvider.keys()].sort(
        (a, b) => Number(b === 'ollama') - Number(a === 'ollama') || a.localeCompare(b),
      )
      for (const providerId of providerOrder) {
        const best = othersByProvider
          .get(providerId)!
          .sort((a, b) => b.contextWindow - a.contextWindow)[0]
        push(best?.id)
      }
      if (chain.length) fallbacks[model.id] = chain
    }
    ;(gateway as unknown as { options: { fallbacks?: Record<string, string[]> } }).options.fallbacks = fallbacks
    gateway.replaceAll(providers, models, config.defaultModel ?? pickDefaultModel(models)?.id)
  }

  function readProviderRows(): CachedProvider[] {
    const rows = db.all<{
      id: string
      kind: string
      label: string
      base_url: string
      api_key_enc: string | null
      enabled: number
      models_json: string
      owner_id: string | null
    }>('SELECT * FROM providers ORDER BY id')
    const out: CachedProvider[] = []
    for (const row of rows) {
      if (!row.enabled) continue
      let apiKey: string | undefined
      if (row.api_key_enc) {
        try {
          apiKey = secretBox.decrypt(row.api_key_enc)
        } catch (err) {
          console.warn(`[adnova] could not decrypt key for provider ${row.id}:`, err)
        }
      }
      let stored: Array<Partial<ModelInfo> & { name: string }> = []
      try {
        stored = JSON.parse(row.models_json)
      } catch {
        stored = []
      }
      // Catalogs imported before non-chat models were filtered still list
      // embeddings, rerankers and safety classifiers. Hide them from the chat
      // picker; keep everything if the provider somehow only has those.
      const chatModels = stored.filter((model) => isChatModelName(model.name))
      if (chatModels.length) stored = chatModels
      // Cloud providers saved before context size was decoupled from the
      // free/self-hosted flag carry the 32k local default. Repair them so a
      // free-tier cloud model is not treated as a small local window.
      const cloudEndpoint =
        (row.kind === 'openai' || row.kind === 'anthropic') &&
        !isPrivateProviderUrl(row.base_url)
      const providerConfig: ProviderConfig = {
        id: row.id,
        kind: row.kind as ProviderConfig['kind'],
        label: row.label,
        baseUrl: row.base_url,
        apiKey,
        enabled: true,
        models: stored.map((m) => ({
          name: m.name,
          label: m.label,
          contextWindow:
            cloudEndpoint && m.contextWindow === 32768 ? undefined : m.contextWindow,
          inputPerMTokens: m.inputPerMTokens,
          outputPerMTokens: m.outputPerMTokens,
          supportsTools: m.supportsTools,
          local: m.local,
        })),
      }
      out.push({
        config: providerConfig,
        models: defaultModelsFor(providerConfig),
        ownerId: row.owner_id,
      })
    }
    return out
  }

  function seedProvidersIfEmpty(): void {
    const count = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM providers')
    if (Number(count?.n ?? 0) > 0) return
    for (const seed of seedProviderConfigs(process.env)) {
      db.run(
        `INSERT INTO providers (id, kind, label, base_url, api_key_enc, enabled, models_json, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
        seed.config.id,
        seed.config.kind,
        seed.config.label,
        seed.config.baseUrl,
        seed.config.apiKey ? secretBox.encrypt(seed.config.apiKey) : null,
        JSON.stringify(
          seed.models.map((m) => ({
            name: m.name,
            label: m.label,
            contextWindow: m.contextWindow,
            inputPerMTokens: m.inputPerMTokens,
            outputPerMTokens: m.outputPerMTokens,
            supportsTools: m.supportsTools,
          })),
        ),
        Date.now(),
      )
    }
  }

  function seedPlans(): void {
    const count = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM plans')
    if (Number(count?.n ?? 0) > 0) return
    db.run(
      `INSERT INTO plans (id, name, monthly_price_gbp, daily_token_limit, allowed_models_json, features_json)
       VALUES ('free', 'Free', 0, 200000, '[]', '{"ads":true}')`,
    )
    db.run(
      `INSERT INTO plans (id, name, monthly_price_gbp, daily_token_limit, allowed_models_json, features_json)
       VALUES ('premium', 'Premium', 5, 2000000, '[]', '{"ads":false}')`,
    )
  }

  seedProvidersIfEmpty()
  seedPlans()

  if (config.bootstrapAdmin) {
    const existing = db.get<{ id: string }>('SELECT id FROM users WHERE email = ?', config.bootstrapAdmin.email.toLowerCase())
    if (!existing) {
      await auth.createUser({
        email: config.bootstrapAdmin.email,
        password: config.bootstrapAdmin.password,
        name: 'Administrator',
        role: 'admin',
      })
      console.log(`[adnova] created administrator ${config.bootstrapAdmin.email}`)
    }
  }

  const integrations: App['integrations'] = {
    list(userId) {
      return db.all(
        'SELECT id, kind, label, account, created_at FROM integrations WHERE user_id = ? ORDER BY created_at DESC',
        userId,
      )
    },
    async connectGithub(userId, token) {
      const response = await fetch(`${config.githubApiBase}/user`, {
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${token}`,
          'user-agent': 'adnova',
        },
        signal: AbortSignal.timeout(10_000),
      })
      if (!response.ok) {
        throw new Error(
          response.status === 401
            ? 'GitHub rejected that token.'
            : `GitHub returned HTTP ${response.status} while checking the token.`,
        )
      }
      const account = (await response.json()) as { login?: unknown }
      const login = String(account.login ?? '').slice(0, 80)
      if (!login) throw new Error('GitHub did not return an account for that token.')
      const now = Date.now()
      const row = db.get<{ id: string }>(
        `INSERT INTO integrations (id, user_id, kind, label, account, token_enc, created_at, updated_at)
         VALUES (?, ?, 'github', 'GitHub', ?, ?, ?, ?)
         ON CONFLICT(user_id, kind) DO UPDATE SET account = excluded.account,
           token_enc = excluded.token_enc, updated_at = excluded.updated_at
         RETURNING id`,
        `int_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        userId,
        login,
        secretBox.encrypt(token),
        now,
        now,
      )
      return { id: row!.id, account: login }
    },
    disconnect(userId, id) {
      db.run('DELETE FROM integrations WHERE id = ? AND user_id = ?', id, userId)
    },
    githubToken(userId) {
      const row = db.get<{ token_enc: string }>(
        'SELECT token_enc FROM integrations WHERE user_id = ? AND kind = ?',
        userId,
        'github',
      )
      if (!row) return undefined
      try {
        return secretBox.decrypt(row.token_enc)
      } catch {
        return undefined
      }
    },
  }

  const publish = (event: AgentEvent) => {
    const sinks = subscribers.get(event.runId)
    if (sinks) for (const sink of sinks) sink(event)
  }

  const app: App = {
    config,
    db,
    auth,
    workspaces,
    git,
    previews,
    secrets,
    screenshots,
    reviews,
    memory: memories,
    terminals,
    usage,
    integrations,
    orchestrator: undefined as unknown as AgentOrchestrator,
    getGateway: () => gateway,
    async reloadProviders() {
      providerCache = readProviderRows()
      applyProviders()
    },
    providerConfig(id) {
      return providerCache.find((entry) => entry.config.id === id)?.config
    },
    providerViews() {
      return providerCache.map((p) => ({
        id: p.config.id,
        kind: p.config.kind,
        label: p.config.label,
        baseUrl: p.config.baseUrl,
        enabled: p.config.enabled,
        hasKey: Boolean(p.config.apiKey),
        ownerId: p.ownerId,
        scope: p.ownerId ? ('personal' as const) : ('shared' as const),
        models: p.models.map((m) => ({
          name: m.name,
          id: m.id,
          contextWindow: m.contextWindow,
          local: m.local,
        })),
      }))
    },
    async deleteUser(id) {
      const removed = await deleteUserAccount(
        {
          db,
          stopPreview: (projectId) => previews.stop(projectId),
          trashWorkspace: (projectId) => workspaces.trash(projectId),
          cancelRun: (runId) => {
            orchestrator.cancel(runId)
          },
        },
        id,
      )
      return { projects: removed.projects }
    },
    async saveProvider(input) {
      const existing = db.get<{ api_key_enc: string | null; models_json: string; owner_id: string | null }>(
        'SELECT api_key_enc, models_json, owner_id FROM providers WHERE id = ?',
        input.id,
      )
      const apiKeyEnc = input.apiKey
        ? secretBox.encrypt(input.apiKey)
        : (existing?.api_key_enc ?? null)
      let models = input.models
      if (!models?.length && existing?.models_json) {
        try {
          models = JSON.parse(existing.models_json)
        } catch {
          models = undefined
        }
      }
      if (!models?.length) {
        models = [{ name: input.kind === 'ollama' ? 'qwen2.5-coder:7b' : 'gpt-4o-mini' }]
      }
      const ownerId = input.ownerId === undefined ? (existing?.owner_id ?? null) : input.ownerId
      db.run(
        `INSERT INTO providers (id, kind, label, base_url, api_key_enc, enabled, models_json, owner_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, label = excluded.label,
           base_url = excluded.base_url, api_key_enc = excluded.api_key_enc,
           enabled = excluded.enabled, models_json = excluded.models_json,
           owner_id = excluded.owner_id, updated_at = excluded.updated_at`,
        input.id,
        input.kind,
        input.label,
        input.baseUrl,
        apiKeyEnc,
        input.enabled === false ? 0 : 1,
        JSON.stringify(models),
        ownerId,
        Date.now(),
      )
      await app.reloadProviders()
    },
    async removeProvider(id) {
      db.run('DELETE FROM providers WHERE id = ?', id)
      await app.reloadProviders()
    },
    subscribe(runId, sink) {
      const set = subscribers.get(runId) ?? new Set<SseSink>()
      set.add(sink)
      subscribers.set(runId, set)
      return () => {
        set.delete(sink)
        if (!set.size) subscribers.delete(runId)
      }
    },
    publish,
    activity(projectId, userId, action, detail) {
      db.run(
        'INSERT INTO project_activity (project_id, user_id, action, detail, at) VALUES (?, ?, ?, ?, ?)',
        projectId,
        userId,
        action,
        detail.slice(0, 300),
        Date.now(),
      )
    },
    audit(actorId, action, target, detail, ip) {
      db.run(
        'INSERT INTO audit_logs (actor_id, action, target, detail_json, ip, at) VALUES (?, ?, ?, ?, ?, ?)',
        actorId,
        action,
        target ?? null,
        JSON.stringify(detail ?? {}),
        ip ?? null,
        Date.now(),
      )
    },
  }

  // Persist project activity from route handlers.
  providerCache = readProviderRows()
  applyProviders()

  const orchestrator = new AgentOrchestrator({
    gateway,
    runner: (projectId) => ({
      run: (command, options) => workspaces.runCommand(projectId, command, options),
    }),
    bus,
    runTools: ({ projectId, userId }) => ({
      // Baseline for the run's own mid-run spend check; the gateway resolves
      // the live allowance from userId before every call.
      budget: userId ? budgetSnapshotFor(userId) : undefined,
      saveArtifact: async (draft) => {
        const valid = validateArtifact(draft)
        if (!valid.ok) throw new Error(valid.error)
        const artifact = insertArtifact(db, {
          projectId,
          userId,
          title: secrets.redact(projectId, valid.title),
          kind: valid.kind,
          content: secrets.redact(projectId, valid.content),
        })
        return { id: artifact.id, title: artifact.title }
      },
      listProjectData: async () => listProjectData(db, projectId),
      readProjectData: async (name) => {
        const entry = readProjectData(db, projectId, name)
        return { ...entry, content: secrets.redact(projectId, entry.content) }
      },
      remember: async (entry) => {
        const clean = (items?: string[]) =>
          items?.map((item) => secrets.redact(projectId, item)).filter(Boolean)
        await memories.remember(projectId, {
          done: clean(entry.done),
          next: clean(entry.next),
          decisions: clean(entry.decisions),
        })
      },
      clearMemory: async () => {
        await memories.clear(projectId)
      },
      githubToken: userId ? integrations.githubToken(userId) : undefined,
      githubApiBase: config.githubApiBase,
      redact: (text) => secrets.redact(projectId, text),
      capturePreview: async ({ path, fullPage, interactions, baseline }) => {
        let state = previews.get(projectId)
        if (!state || state.status !== 'running') state = await previews.start(projectId)
        if (state.status !== 'running') {
          throw new Error(
            `The preview is not running (${state.status}). ${state.error ?? 'Start the dev server, then retry.'}`.slice(
              0,
              600,
            ),
          )
        }
        const target = `http://127.0.0.1:${state.port}/${path.replace(/^\/+/, '')}`
        const capture = await capturePage(target, { fullPage, interactions })
        const saved = await screenshots.save(projectId, capture.png)
        const visual = await baselines.compare(projectId, path, capture.png, baseline === 'update')
        return {
          url: capture.metrics.url || target,
          title: capture.metrics.title,
          viewport: capture.metrics.viewport,
          document: capture.metrics.document,
          overflow: capture.metrics.overflow,
          brokenImages: capture.metrics.brokenImages,
          text: capture.metrics.text,
          console: capture.console,
          failedRequests: capture.failedRequests,
          interactions: capture.interactions,
          contrast: capture.metrics.contrast,
          tapTargets: capture.metrics.tapTargets,
          performance: capture.metrics.performance,
          visual: {
            status: visual.status,
            changedPercent: Math.round(visual.changedPercent * 10) / 10,
            baselineAt: visual.baselineAt,
          },
          screenshotPath: join(config.dataDir, 'screenshots', projectId, saved.name),
          screenshotUrl: `/api/projects/${projectId}/screenshots/${encodeURIComponent(saved.name)}`,
          // Attached to the conversation only when the run's model supports vision.
          screenshot:
            saved.bytes <= MAX_ATTACHED_IMAGE_BYTES
              ? { mimeType: 'image/png', base64: capture.png.toString('base64') }
              : undefined,
          bytes: saved.bytes,
        }
      },
      // Self-improvement tools: give the agent read/edit access to AD NOVA source.
      adnovaRoot: import.meta.dir,
    }),
  })
  app.orchestrator = orchestrator

  // Element picker: crop one element the user clicked in the live preview.
  app.capturePreviewElement = async (projectId, { path, selector }) => {
    let state = previews.get(projectId)
    if (!state || state.status !== 'running') state = await previews.start(projectId)
    if (state.status !== 'running') {
      throw new Error(
        `The preview is not running (${state.status}). ${state.error ?? 'Start the dev server, then retry.'}`.slice(
          0,
          600,
        ),
      )
    }
    const target = `http://127.0.0.1:${state.port}/${path.replace(/^\/+/, '')}`
    const capture = await capturePage(target, { elementSelector: selector })
    if (!capture.element) {
      if (capture.png.length === 0) {
        throw new Error(
          'Element screenshots need Chromium or Chrome installed on the server (sudo apt install -y chromium). ' +
            'The element was picked, but no browser is available to photograph it.',
        )
      }
      throw new Error('The element could not be captured.')
    }
    const saved = await screenshots.save(projectId, capture.element.png)
    return {
      selector,
      tag: capture.element.tag,
      text: capture.element.text,
      rect: capture.element.rect,
      styles: capture.element.styles,
      screenshotUrl: `/api/projects/${projectId}/screenshots/${encodeURIComponent(saved.name)}`,
    }
  }

  bus.subscribe(async (event) => {
    try {
      db.run(
        'INSERT INTO agent_events (run_id, type, payload_json, at) VALUES (?, ?, ?, ?)',
        event.runId,
        event.type,
        JSON.stringify(event),
        event.at ?? Date.now(),
      )
    } catch (err) {
      console.error('[adnova] failed to persist agent event', err)
    }
    publish(event)

    // Keep the stored run status in step with the live orchestrator. It was
    // only written at the end, so the admin view showed "planning" for a run
    // that had been working for minutes.
    if (event.type === 'task_started' && event.taskId !== 'plan') {
      db.run(
        "UPDATE agent_runs SET status = 'running' WHERE id = ? AND status IN ('planning', 'paused')",
        event.runId,
      )
    } else if (event.type === 'run_paused') {
      db.run("UPDATE agent_runs SET status = 'paused' WHERE id = ? AND status IN ('planning', 'running')", event.runId)
    } else if (event.type === 'run_resumed') {
      db.run("UPDATE agent_runs SET status = 'running' WHERE id = ? AND status = 'paused'", event.runId)
    }

    if (event.type === 'run_finished') {
      const run = orchestrator.getRun(event.runId)
      const row = db.get<{ user_id: string; project_id: string; conversation_id: string | null; model: string }>(
        'SELECT user_id, project_id, conversation_id, model FROM agent_runs WHERE id = ?',
        event.runId,
      )
      if (row) {
        db.run(
          'UPDATE agent_runs SET status = ?, subtasks_json = ?, usage_json = ?, cost_usd = ?, finished_at = ?, model = ? WHERE id = ?',
          event.status,
          JSON.stringify(run?.subtasks ?? []),
          JSON.stringify(run?.usage ?? {}),
          run?.costUsd ?? 0,
          Date.now(),
          run?.model ?? row.model,
          event.runId,
        )
        // Local models cost $0 but still consume tokens and must count toward
        // usage, run history and the per-account daily token limit.
        if (run && (run.usage.totalTokens > 0 || run.costUsd > 0)) {
          usage.record({
            userId: row.user_id,
            projectId: row.project_id,
            runId: event.runId,
            modelId: run.model ?? row.model ?? 'unknown',
            providerId: 'gateway',
            usage: run.usage,
            costUsd: run.costUsd,
          })
        }
        if (row.conversation_id) {
          const summary = event.type === 'run_finished' ? event.summary : ''
          db.run(
            'INSERT INTO messages (id, conversation_id, role, content, created_at, meta_json) VALUES (?, ?, ?, ?, ?, ?)',
            `msg_${crypto.randomUUID().slice(0, 12)}`,
            row.conversation_id,
            'assistant',
            `[${event.status}] ${summary || 'Run finished'}`.slice(0, 20000),
            Date.now(),
            JSON.stringify({ runId: event.runId, usage: run?.usage ?? null, costUsd: run?.costUsd ?? 0 }),
          )
        }
        // Persist agent activity events to DB so they survive page refreshes
        // and agent completion. Save the subtasks and usage as an activity record.
        if (row.conversation_id && run?.subtasks) {
          try {
            const activitySummary = JSON.stringify({
              runId: event.runId,
              status: event.status,
              subtasks: run?.subtasks ?? [],
              usage: run?.usage ?? {},
              costUsd: run?.costUsd ?? 0,
            })
            db.run(
              'INSERT INTO agent_activity (id, conversation_id, run_id, activity_json, created_at) VALUES (?, ?, ?, ?, ?)',
              `act_${crypto.randomUUID().slice(0, 12)}`,
              row.conversation_id,
              event.runId,
              activitySummary,
              Date.now(),
            )
          } catch (err) {
            console.error('[adnova] failed to persist agent activity', err)
          }
        }
        // Persist durable workspace memory so the next run knows what is done
        // and what still needs doing.
        try {
          const subtasks = run?.subtasks ?? []
          const done = subtasks
            .filter((task) => task.status === 'success')
            .map((task) => `${task.title} (${task.role})`)
          const pending = subtasks
            .filter((task) => task.status === 'failed' || task.status === 'cancelled' || task.status === 'pending')
            .map((task) => `${task.title} (${task.role})`)
          if (!pending.length && event.status !== 'success') {
            pending.push(`Retry: ${run?.task ?? 'the last request'}`)
          }
          await memories.recordRun(row.project_id, {
            runId: event.runId,
            status: event.status,
            task: run?.task ?? '',
            summary: event.summary,
            verified: event.verified === true,
            done,
            next: pending,
          })
        } catch (err) {
          console.error('[adnova] failed to update project memory', err)
        }
      }
      setTimeout(() => {
        subscribers.delete(event.runId)
      }, 60_000)
    }
  })

  const router = createRoutes(app)

  const server = Bun.serve<SocketData>({
    port: config.port,
    hostname: config.host,
    maxRequestBodySize: 12 * 1024 * 1024,
    idleTimeout: 60,
    async fetch(request, srv) {
      const url = new URL(request.url)

      if (url.pathname === '/ws/terminal') {
        const authResult = authenticateWs(app, request)
        if (!authResult) return new Response('Unauthorized', { status: 401 })
        const projectId = url.searchParams.get('projectId') ?? ''
        const project = db.get<{ id: string; owner_id: string }>(
          'SELECT id, owner_id FROM projects WHERE id = ?',
          projectId,
        )
        if (!project) return new Response('Project not found', { status: 404 })
        if (project.owner_id !== authResult.userId && authResult.role !== 'admin') {
          return new Response('Forbidden', { status: 403 })
        }
        const upgraded = srv.upgrade(request, {
          data: {
            socketId: crypto.randomUUID(),
            projectId,
            userId: authResult.userId,
          },
        })
        return upgraded ? undefined : new Response('Upgrade failed', { status: 400 })
      }

      // Dev-server HMR: forward the upgrade to the preview's loopback port.
      const previewSocket = url.pathname.match(/^\/api\/projects\/([^/]+)\/preview(\/.*)?$/)
      if (previewSocket && request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
        const projectId = decodeURIComponent(previewSocket[1]!)
        const project = db.get<{ owner_id: string }>('SELECT owner_id FROM projects WHERE id = ?', projectId)
        if (!project) return new Response('Project not found', { status: 404 })
        const previewPath = previewSocket[2] ?? '/'
        const segments = previewPath.replace(/^\/+/, '').split('/')
        const token = segments[0] ?? ''
        let upstreamPath = previewPath
        let authorized = false
        // A sandboxed preview may not send the session cookie on its HMR socket.
        if (token && previews.authorize(projectId, token)) {
          authorized = true
          upstreamPath = `/${segments.slice(1).join('/')}`
        } else {
          const authResult = authenticateWs(app, request)
          if (!authResult) return new Response('Unauthorized', { status: 401 })
          const member = db.get<{ user_id: string }>(
            'SELECT user_id FROM project_members WHERE project_id = ? AND user_id = ?',
            projectId,
            authResult.userId,
          )
          if (project.owner_id !== authResult.userId && authResult.role !== 'admin' && !member) {
            return new Response('Forbidden', { status: 403 })
          }
        }
        const upstreamUrl = previews.upstreamSocketUrl(projectId, upstreamPath, url.search)
        if (!upstreamUrl) return new Response('Preview is not running', { status: 409 })
        const upgraded = srv.upgrade(request, { data: { projectId, upstreamUrl } })
        return upgraded ? undefined : new Response('Upgrade failed', { status: 400 })
      }

      if (url.pathname.startsWith('/api/')) {
        const match = router.match(request.method, url.pathname)
        if (!match) {
          if (router.allowedMethods(url.pathname).length) {
            return json({ error: 'Method not allowed' }, { status: 405 })
          }
          return json({ error: 'Not found' }, { status: 404 })
        }
        const ctx = {
          req: request,
          url,
          params: match.params,
          ip: clientIp(
            request,
            srv.requestIP(request)?.address ?? '0.0.0.0',
            app.config.trustProxy,
          ),
          body: async <T,>() => readJson<T>(request),
        }
        try {
          return await match.handler(ctx)
        } catch (err) {
          return errorResponse(err, crypto.randomUUID().slice(0, 8))
        }
      }

      return serveStatic(request, url)
    },
    websocket: {
      open(ws) {
        if ('upstreamUrl' in ws.data) {
          attachPreviewUpstream(ws, ws.data.upstreamUrl)
          return
        }
        terminals.open(
          ws.data.socketId,
          ws.data.projectId,
          (data) => {
            try {
              ws.send(data)
            } catch {
              /* closed */
            }
          },
          () => {
            try {
              ws.close()
            } catch {
              /* closed */
            }
          },
        )
      },
      message(ws, message) {
        if ('upstreamUrl' in ws.data) {
          forwardPreviewMessage(ws, typeof message === 'string' ? message : new Uint8Array(message))
          return
        }
        let payload: { type?: string; data?: string } | null = null
        try {
          payload = JSON.parse(typeof message === 'string' ? message : new TextDecoder().decode(message))
        } catch {
          return
        }
        if (payload?.type === 'input' && typeof payload.data === 'string') {
          terminals.write(ws.data.socketId, payload.data)
        }
        if (payload?.type === 'close') terminals.close(ws.data.socketId)
      },
      close(ws) {
        if ('upstreamUrl' in ws.data) {
          closePreviewUpstream(ws)
          return
        }
        terminals.close(ws.data.socketId)
      },
    },
  })

  setInterval(() => auth.cleanupExpired(), 60 * 60 * 1000)

  const shutdown = () => {
    console.log('\n[adnova] shutting down')
    terminals.closeAll()
    for (const projectId of new Set(db.all<{ project_id: string }>('SELECT DISTINCT project_id FROM preview_sessions').map((r) => r.project_id))) {
      void previews.stop(projectId)
    }
    server.stop(true)
    db.close()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)

  const models = gateway.listModels()
  console.log(`
  AD NOVA AI CODER
  ─────────────────────────────────────────────
  URL        ${config.publicUrl}
  Data       ${config.dataDir}
  Sandbox    ${config.sandboxMode}
  Spend cap  $${config.spendLimitUsd.toFixed(2)}
  Models     ${models.length ? models.map((m) => m.id).join(', ') : 'none configured'}
  Admin      ${config.bootstrapAdmin ? config.bootstrapAdmin.email : 'first registered user becomes admin'}
  `)
}

// ---- helpers ----

interface TerminalSocketData {
  socketId: string
  projectId: string
  userId: string
}

/** A browser HMR socket bridged to the project's dev server. */
interface PreviewSocketData {
  projectId: string
  upstreamUrl: string
}

type SocketData = TerminalSocketData | PreviewSocketData

function authenticateWs(app: App, request: Request): { userId: string; role: string } | null {
  const url = new URL(request.url)
  const bearer = request.headers.get('authorization')
  if (bearer?.startsWith('Bearer ')) {
    const token = app.auth.resolveApiToken(bearer.slice(7).trim())
    if (token) return { userId: token.user.id, role: token.user.role }
  }
  const queryToken = url.searchParams.get('token')
  if (queryToken) {
    const token = app.auth.resolveApiToken(queryToken)
    if (token) return { userId: token.user.id, role: token.user.role }
  }
  const cookies = parseCookies(request.headers.get('cookie'))
  const session = app.auth.resolveSession(cookies[SESSION_COOKIE])
  if (session) return { userId: session.user.id, role: session.user.role }
  return null
}

async function serveStatic(request: Request, url: URL): Promise<Response> {
  if (!existsSync(WEB_DIST)) {
    return new Response(
      `<!doctype html><html><head><meta charset="utf-8"><title>AD NOVA AI CODER</title>
       <style>body{font-family:ui-sans-serif,system-ui;background:#0a0f1e;color:#e6ecff;padding:3rem;line-height:1.6}code{background:#15203a;padding:.15rem .4rem;border-radius:4px}</style>
       </head><body><h1>AD NOVA AI CODER API is running</h1>
       <p>The web client has not been built yet. Run <code>bun run build:web</code> (or <code>bun run dev</code> for the Vite dev server) and reload.</p>
       <p>Health: <a style="color:#63e6ff" href="/api/health">/api/health</a></p></body></html>`,
      { headers: { 'content-type': 'text/html; charset=utf-8' } },
    )
  }
  let pathname: string
  try {
    pathname = decodeURIComponent(url.pathname)
  } catch {
    return new Response('Bad request', { status: 400 })
  }
  if (pathname === '/') pathname = '/index.html'
  const distRoot = normalize(WEB_DIST)
  const candidate = normalize(join(distRoot, pathname))
  if (candidate !== distRoot && !candidate.startsWith(`${distRoot}${sep}`)) {
    return new Response('Forbidden', { status: 403 })
  }
  try {
    assertNoSymlinkEscape(distRoot, candidate)
  } catch {
    return new Response('Forbidden', { status: 403 })
  }
  if (existsSync(candidate)) {
    const file = Bun.file(candidate)
    const headers: Record<string, string> = {}
    if (pathname.startsWith('/assets/')) {
      headers['cache-control'] = 'public, max-age=31536000, immutable'
    } else {
      headers['cache-control'] = 'no-cache'
    }
    return new Response(file, { headers })
  }
  // SPA fallback
  const index = Bun.file(join(WEB_DIST, 'index.html'))
  if (await index.exists()) {
    return new Response(index, { headers: { 'cache-control': 'no-cache' } })
  }
  return new Response('Not found', { status: 404 })
}

function pickDefaultModel(models: ModelInfo[]): ModelInfo | undefined {
  return (
    // The deterministic model is only registered when explicitly enabled, so
    // it wins in tests and demo installations.
    models.find((m) => m.providerId === 'mock') ??
    models.find((m) => m.local && m.providerId === 'ollama' && /coder/i.test(m.name)) ??
    models.find((m) => m.local) ??
    models[0]
  )
}

main().catch((err) => {
  console.error('[adnova] failed to start:', err)
  process.exit(1)
})
