import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AgentOrchestrator,
  AgentRun,
  EventBus,
  LocalCommandRunner,
  MockProvider,
  ModelGateway,
  defaultModelsFor,
  detectVerifyCommand,
  detectVerifyCommands,
  type AgentEvent,
} from '@adnova/core'

let root: string
let provider: MockProvider
let gateway: ModelGateway

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'adnova-agent-'))
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

function makeGateway(
  script: Parameters<typeof MockProvider.prototype.push>[0][] = [],
  contextWindow?: number,
) {
  provider = new MockProvider('mock', script)
  const config = {
    id: 'mock',
    kind: 'mock' as const,
    label: 'Mock',
    baseUrl: 'mock://local',
    enabled: true,
    models: [{ name: 'mock-coder', ...(contextWindow ? { contextWindow } : {}) }],
  }
  gateway = new ModelGateway({
    models: defaultModelsFor(config),
    providers: [provider],
    spendLimitUsd: 0,
  })
  return gateway
}

describe('agent run loop', () => {
  test('writes a file through a tool call and reports success', async () => {
    const bus = new EventBus()
    const events: AgentEvent[] = []
    bus.subscribe((event) => events.push(event))

    const run = new AgentRun({
      role: 'coding',
      task: 'Create hello.txt',
      workspace: root,
      gateway: makeGateway([
        {
          toolCalls: [
            {
              id: 'c1',
              type: 'function',
              function: { name: 'write_file', arguments: JSON.stringify({ path: 'hello.txt', content: 'hello adnova' }) },
            },
          ],
        },
        { text: 'Created hello.txt' },
      ]),
      runner: new LocalCommandRunner({ cwd: root }),
      bus,
      autoApprove: true,
    })

    const result = await run.run()
    expect(result.status).toBe('success')
    expect(result.summary).toContain('Created hello.txt')
    expect(await readFile(join(root, 'hello.txt'), 'utf8')).toBe('hello adnova')
    expect(events.some((e) => e.type === 'tool_call')).toBe(true)
    expect(events.some((e) => e.type === 'tool_result' && e.ok)).toBe(true)
    expect(result.usage.totalTokens).toBeGreaterThan(0)
  })

  test('pauses for approval before overwriting and resumes when approved', async () => {
    await writeFile(join(root, 'existing.txt'), 'original')
    const bus = new EventBus()
    const events: AgentEvent[] = []
    bus.subscribe((event) => events.push(event))

    const run = new AgentRun({
      role: 'coding',
      task: 'Overwrite existing.txt',
      workspace: root,
      gateway: makeGateway([
        {
          toolCalls: [
            {
              id: 'c2',
              type: 'function',
              function: { name: 'write_file', arguments: JSON.stringify({ path: 'existing.txt', content: 'replaced' }) },
            },
          ],
        },
        { text: 'Overwrote the file after approval' },
      ]),
      runner: new LocalCommandRunner({ cwd: root }),
      bus,
    })

    const pending = run.run()
    // Wait for the approval request, then approve it.
    const approval = await waitFor(events, 'approval_required')
    expect(approval.type).toBe('approval_required')
    expect(run.resolveApproval((approval as { callId: string }).callId, true)).toBe(true)
    const result = await pending
    expect(result.status).toBe('success')
    expect(await readFile(join(root, 'existing.txt'), 'utf8')).toBe('replaced')
  })

  test('denies the write when approval is refused', async () => {
    await writeFile(join(root, 'protected.txt'), 'keep me')
    const bus = new EventBus()
    const events: AgentEvent[] = []
    bus.subscribe((event) => events.push(event))
    const run = new AgentRun({
      role: 'coding',
      task: 'Overwrite protected.txt',
      workspace: root,
      gateway: makeGateway([
        {
          toolCalls: [
            {
              id: 'c3',
              type: 'function',
              function: { name: 'write_file', arguments: JSON.stringify({ path: 'protected.txt', content: 'nope' }) },
            },
          ],
        },
        { text: 'Could not write the file' },
      ]),
      runner: new LocalCommandRunner({ cwd: root }),
      bus,
    })
    const pending = run.run()
    const approval = await waitFor(events, 'approval_required')
    run.resolveApproval((approval as { callId: string }).callId, false)
    await pending
    expect(await readFile(join(root, 'protected.txt'), 'utf8')).toBe('keep me')
  })

  test('cancellation stops the run', async () => {
    const run = new AgentRun({
      role: 'coding',
      task: 'long task',
      workspace: root,
      gateway: makeGateway([{ text: 'working' }, { text: 'still working' }]),
      runner: new LocalCommandRunner({ cwd: root }),
    })
    const pending = run.run()
    run.cancel()
    const result = await pending
    expect(result.status).toBe('cancelled')
  })

  test('attaches a picked preview image for a vision model', async () => {
    const provider = new MockProvider('mock', [{ text: 'Looked at the selected element' }])
    const gateway = new ModelGateway({
      models: defaultModelsFor({
        id: 'mock',
        kind: 'mock',
        label: 'Mock',
        baseUrl: 'mock://local',
        enabled: true,
        models: [{ name: 'mock-coder', supportsVision: true }],
      }),
      providers: [provider],
      spendLimitUsd: 0,
      maxRetries: 0,
    })
    const images = [{ mimeType: 'image/png', base64: 'aGVsbG8=' }]
    const run = new AgentRun({
      role: 'coding',
      task: 'Update the selected heading',
      workspace: root,
      gateway,
      runner: new LocalCommandRunner({ cwd: root }),
      images,
    })

    const result = await run.run()
    expect(result.status).toBe('success')
    const initialUserMessage = provider.calls[0]?.messages.find((message) => message.role === 'user')
    expect(initialUserMessage?.images).toEqual(images)
  })

  test('reports provider failures instead of pretending to succeed', async () => {
    const failing = new MockProvider('failing')
    failing.chat = async function* () {
      throw new Error('provider offline')
    }
    const badGateway = new ModelGateway({
      models: defaultModelsFor({
        id: 'failing',
        kind: 'mock',
        label: 'Failing',
        baseUrl: 'mock://x',
        enabled: true,
        models: [{ name: 'mock-coder' }],
      }),
      providers: [failing],
      spendLimitUsd: 0,
      maxRetries: 0,
      sleep: async () => undefined,
    })
    const run = new AgentRun({
      role: 'coding',
      task: 'do something',
      workspace: root,
      gateway: badGateway,
      runner: new LocalCommandRunner({ cwd: root }),
    })
    const result = await run.run()
    expect(result.status).toBe('failed')
    expect(result.summary).toContain('provider offline')
  })
})

describe('multi-agent orchestration', () => {
  class PlanningGateProvider extends MockProvider {
    private started!: () => void
    private release!: () => void
    readonly planningStarted = new Promise<void>((resolve) => {
      this.started = resolve
    })
    private readonly planningHeld = new Promise<void>((resolve) => {
      this.release = resolve
    })

    releasePlan() {
      this.release()
    }

    override async *chat(request: any) {
      this.calls.push(request)
      if (String(request.messages[0]?.content ?? '').includes('Manager Agent')) {
        this.started()
        await this.planningHeld
        yield {
          delta: JSON.stringify({
            summary: 'Paused plan',
            subtasks: [
              { role: 'coding', title: 'Write', instructions: 'Write paused.txt', parallel: false },
            ],
          }),
        }
        return
      }
      yield { delta: 'done' }
    }
  }

  const planningGateway = (provider: MockProvider) =>
    new ModelGateway({
      models: defaultModelsFor({
        id: 'mock',
        kind: 'mock' as const,
        label: 'Mock',
        baseUrl: 'mock://local',
        enabled: true,
        models: [{ name: 'mock-coder' }],
      }),
      providers: [provider],
      spendLimitUsd: 0,
      maxRetries: 0,
    })

  test('pause during planning waits for resume before starting subtasks', async () => {
    const provider = new PlanningGateProvider('mock')
    const events: AgentEvent[] = []
    const bus = new EventBus()
    bus.subscribe((event) => events.push(event))
    const orchestrator = new AgentOrchestrator({
      gateway: planningGateway(provider),
      runner: new LocalCommandRunner({ cwd: root }),
      bus,
      autoApprove: true,
    })
    const run = orchestrator.start({
      projectId: 'prj_pause_planning',
      workspace: root,
      task: 'Pause while planning',
    })

    await provider.planningStarted
    expect(orchestrator.pause(run.id)).toBe(true)
    provider.releasePlan()
    await waitFor(events, 'task_started')
    expect(run.status).toBe('paused')
    expect(provider.calls).toHaveLength(1)
    expect(events.some((event) => event.type === 'task_started' && event.role !== 'manager')).toBe(false)

    expect(orchestrator.resume(run.id)).toBe(true)
    const finished = await waitForRun(orchestrator, run.id)
    expect(finished.status).toBe('success')
    expect(finished.subtasks[0]?.status).toBe('success')
  })

  test('cancel during planning ends the run without starting subtasks', async () => {
    const provider = new PlanningGateProvider('mock')
    const events: AgentEvent[] = []
    const bus = new EventBus()
    bus.subscribe((event) => events.push(event))
    const orchestrator = new AgentOrchestrator({
      gateway: planningGateway(provider),
      runner: new LocalCommandRunner({ cwd: root }),
      bus,
      autoApprove: true,
    })
    const run = orchestrator.start({
      projectId: 'prj_cancel_planning',
      workspace: root,
      task: 'Cancel while planning',
    })

    await provider.planningStarted
    expect(orchestrator.cancel(run.id)).toBe(true)
    provider.releasePlan()
    const finishedEvent = await waitFor(events, 'run_finished')
    expect(finishedEvent).toMatchObject({ type: 'run_finished', status: 'cancelled' })
    const finished = orchestrator.getRun(run.id)!
    expect(finished.status).toBe('cancelled')
    expect(finished.subtasks.every((task) => task.status === 'cancelled')).toBe(true)
    expect(provider.calls).toHaveLength(1)
    expect(events.some((event) => event.type === 'task_started' && event.role !== 'manager')).toBe(false)
  })

  test('plans, runs subtasks and records usage', async () => {
    const gateway = makeGateway([
      // manager plan
      {
        text: JSON.stringify({
          summary: 'Add a file and document it',
          subtasks: [
            { role: 'coding', title: 'Write file', instructions: 'Create notes.md', parallel: false },
            { role: 'documentation', title: 'Document', instructions: 'Append details to notes.md', parallel: false },
          ],
        }),
      },
      // coding subtask
      {
        toolCalls: [
          {
            id: 't1',
            type: 'function',
            function: { name: 'write_file', arguments: JSON.stringify({ path: 'notes.md', content: '# Notes\n' }) },
          },
        ],
      },
      { text: 'wrote notes' },
      // documentation subtask
      { text: 'documented notes' },
    ])
    const bus = new EventBus()
    const events: AgentEvent[] = []
    bus.subscribe((event) => events.push(event))
    const orchestrator = new AgentOrchestrator({
      gateway,
      runner: new LocalCommandRunner({ cwd: root }),
      bus,
      autoApprove: true,
    })
    const run = orchestrator.start({
      projectId: 'prj_test123',
      workspace: root,
      task: 'Add notes',
    })
    const finished = await waitForRun(orchestrator, run.id)
    expect(finished.status).toBe('success')
    expect(finished.subtasks).toHaveLength(2)
    expect(finished.subtasks.every((task) => task.status === 'success')).toBe(true)
    expect(await readFile(join(root, 'notes.md'), 'utf8')).toContain('# Notes')
    expect(events.some((event) => event.type === 'task_started')).toBe(true)
    const managerFinished = events.find(
      (event) => event.type === 'task_finished' && event.taskId === 'plan',
    )
    expect(managerFinished).toMatchObject({ type: 'task_finished', status: 'success' })
    expect(events.filter((event) => event.type === 'run_finished')).toHaveLength(1)
    // Sub-agent work is published under the parent run id so clients see it.
    expect(events.some((event) => event.type === 'tool_call' && event.runId === run.id)).toBe(true)
  })

  test('hands a failed task off to a debugging agent and recovers', async () => {
    const dir = join(root, 'handoff-verify')
    await mkdir(dir, { recursive: true })
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'handoff', scripts: { typecheck: 'node check.js' } }),
    )
    await writeFile(
      join(dir, 'check.js'),
      [
        "const fs = require('node:fs')",
        "if (!fs.existsSync('fixed.txt')) { console.error('fixed.txt is missing'); process.exit(1) }",
        "console.log('typecheck ok')",
      ].join('\n'),
    )

    const events: AgentEvent[] = []
    const bus = new EventBus()
    bus.subscribe((event) => events.push(event))
    const writeCall = (id: string, path: string, content: string) => ({
      id,
      type: 'function' as const,
      function: { name: 'write_file', arguments: JSON.stringify({ path, content }) },
    })
    const orchestrator = new AgentOrchestrator({
      gateway: makeGateway([
        {
          text: JSON.stringify({
            summary: 'Add notes and fix the check',
            subtasks: [
              { role: 'coding', title: 'Add notes', instructions: 'Create notes.md', parallel: false },
            ],
          }),
        },
        { toolCalls: [writeCall('h1', 'notes.md', '# Notes\n')] },
        { text: 'Added notes.md' },
        { text: 'I could not fix the check' },
        { toolCalls: [writeCall('h2', 'fixed.txt', 'done\n')] },
        { text: 'Added fixed.txt and the check passes' },
      ]),
      runner: new LocalCommandRunner({ cwd: dir, env: { PATH: process.env.PATH ?? '' } }),
      bus,
      autoApprove: true,
    })

    const run = orchestrator.start({
      projectId: 'prj_handoff',
      workspace: dir,
      task: 'Add notes and fix the check',
    })
    const finished = await waitForRun(orchestrator, run.id, 15_000)

    expect(finished.status).toBe('success')
    expect(finished.subtasks[0]!.status).toBe('success')
    // The coding attempt ends failed (its check never passed), so the
    // orchestrator hands the subtask to the debugging agent, which fixes it.
    expect(finished.subtasks[0]!.role).toBe('debugging')
    expect(finished.verification.verified).toBe(true)

    const starts = events.filter(
      (event): event is Extract<AgentEvent, { type: 'task_started' }> => event.type === 'task_started',
    )
    expect(starts.some((event) => event.role === 'coding' && event.taskId !== 'plan')).toBe(true)

    const taskEnds = events.filter(
      (event): event is Extract<AgentEvent, { type: 'task_finished' }> =>
        event.type === 'task_finished' && event.taskId !== 'plan',
    )
    expect(taskEnds.map((event) => event.status)).toEqual(['failed', 'success'])
    // The fix message told the model about the verification failure.
    expect(
      provider.calls.some((call) =>
        call.messages.some((message) => message.content.includes('check failed')),
      ),
    ).toBe(true)
  })

  test('serialises a writing handoff after parallel read-only tasks finish', async () => {
    const dir = join(root, 'handoff-parallel')
    await mkdir(dir, { recursive: true })
    const writeCall = (id: string, path: string, content: string) => ({
      id,
      type: 'function' as const,
      function: { name: 'write_file', arguments: JSON.stringify({ path, content }) },
    })

    class ParallelProvider extends MockProvider {
      override async *chat(request: any) {
        this.calls.push(request)
        const system = String(request.messages[0]?.content ?? '')
        if (system.includes('Manager Agent')) {
          yield {
            delta: JSON.stringify({
              summary: 'Review in parallel',
              subtasks: [
                { role: 'research', title: 'Research', instructions: 'Inspect the project', parallel: true },
                { role: 'security', title: 'Audit', instructions: 'Review the project', parallel: true },
              ],
            }),
          }
          return
        }
        if (system.includes('Research Agent')) {
          throw new Error('research model unavailable')
        }
        if (system.includes('Security Review Agent')) {
          await Bun.sleep(250)
          yield { delta: 'Security review complete' }
          return
        }
        if (system.includes('Debugging Agent')) {
          const sawToolResult = request.messages.some((message: any) => message.role === 'tool')
          if (!sawToolResult) {
            yield { toolCalls: [writeCall('hp1', 'handoff.txt', 'fixed\n')] }
            return
          }
          yield { delta: 'Wrote handoff.txt' }
          return
        }
        yield { delta: 'ok' }
      }
    }

    const parallelProvider = new ParallelProvider('mock')
    const config = {
      id: 'mock',
      kind: 'mock' as const,
      label: 'Mock',
      baseUrl: 'mock://local',
      enabled: true,
      models: [{ name: 'mock-coder' }],
    }
    const parallelGateway = new ModelGateway({
      models: defaultModelsFor(config),
      providers: [parallelProvider],
      spendLimitUsd: 0,
      maxRetries: 0,
    })
    const events: AgentEvent[] = []
    const bus = new EventBus()
    bus.subscribe((event) => events.push(event))
    const orchestrator = new AgentOrchestrator({
      gateway: parallelGateway,
      runner: new LocalCommandRunner({ cwd: dir, env: { PATH: process.env.PATH ?? '' } }),
      bus,
      autoApprove: true,
    })

    const run = orchestrator.start({ projectId: 'prj_parallel', workspace: dir, task: 'Review' })
    const finished = await waitForRun(orchestrator, run.id, 15_000)
    expect(finished.status).toBe('success')

    const research = finished.subtasks.find((task) => task.title === 'Research')!
    const security = finished.subtasks.find((task) => task.title === 'Audit')!
    expect(research.status).toBe('success')
    expect(research.role).toBe('debugging')
    expect(security.status).toBe('success')

    const handoffStart = events.findIndex(
      (event) => event.type === 'task_started' && event.taskId === research.id && event.role === 'debugging',
    )
    const securityEnd = events.findIndex(
      (event) =>
        event.type === 'task_finished' &&
        event.taskId === security.id &&
        event.status === 'success',
    )
    expect(securityEnd).toBeGreaterThan(-1)
    expect(handoffStart).toBeGreaterThan(securityEnd)
    expect(await readFile(join(dir, 'handoff.txt'), 'utf8')).toBe('fixed\n')
  })

  test('falls back to a single coding task when planning output is unusable', async () => {
    const gateway = makeGateway([{ text: 'I cannot produce JSON today' }, { text: 'done' }])
    const orchestrator = new AgentOrchestrator({
      gateway,
      runner: new LocalCommandRunner({ cwd: root }),
      autoApprove: true,
    })
    const run = orchestrator.start({ projectId: 'prj_x', workspace: root, task: 'tiny change' })
    const finished = await waitForRun(orchestrator, run.id)
    expect(finished.subtasks).toHaveLength(1)
    expect(finished.subtasks[0]!.role).toBe('coding')
  })
})

describe('context compaction', () => {
  test('keeps a long run inside a small window instead of failing', async () => {
    const dir = join(root, 'compact')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'big.txt'), 'x'.repeat(6000))
    const readCall = (id: string) => ({
      id,
      type: 'function' as const,
      function: { name: 'read_file', arguments: JSON.stringify({ path: 'big.txt' }) },
    })
    const script = [
      ...Array.from({ length: 8 }, (_, index) => ({ toolCalls: [readCall(`r${index}`)] })),
      { text: 'Read big.txt enough times to finish' },
    ]
    const events: AgentEvent[] = []
    const bus = new EventBus()
    bus.subscribe((event) => events.push(event))
    const gateway = makeGateway(script, 12000)
    const run = new AgentRun({
      role: 'coding',
      task: 'Inspect big.txt',
      workspace: dir,
      gateway,
      runner: new LocalCommandRunner({ cwd: dir }),
      bus,
      autoApprove: true,
      verify: false,
    })

    const result = await run.run()
    expect(result.status).toBe('success')
    expect(result.summary).toContain('Read big.txt enough times')
    // Older tool output was dropped so the request never overflowed.
    expect(events.some((event) => event.type === 'context_compacted')).toBe(true)
    expect(provider.calls.length).toBeGreaterThanOrEqual(8)
    expect(
      provider.calls.some((call) =>
        call.messages.some((message) => message.content.includes('Context compacted')),
      ),
    ).toBe(true)
  })
})

describe('automatic verification', () => {
  async function makeProject(name: string): Promise<string> {
    const dir = join(root, name)
    await mkdir(dir, { recursive: true })
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name, scripts: { typecheck: 'node check.js' } }),
    )
    await writeFile(
      join(dir, 'check.js'),
      [
        "const fs = require('node:fs')",
        "if (!fs.existsSync('fixed.txt')) { console.error('fixed.txt is missing'); process.exit(1) }",
        "console.log('typecheck ok')",
      ].join('\n'),
    )
    return dir
  }

  function writeCall(id: string, path: string, content: string) {
    return {
      id,
      type: 'function' as const,
      function: { name: 'write_file', arguments: JSON.stringify({ path, content }) },
    }
  }

  test('detects the project check and prefers typecheck', async () => {
    const dir = await makeProject('verify-detect')
    expect(detectVerifyCommand(dir)).toEqual({ command: 'bun run typecheck', label: 'typecheck' })
    expect(detectVerifyCommand(root)).toBeNull()
  })

  test('synthesizes a tsc typecheck when tsconfig exists without a typecheck script', async () => {
    const dir = join(root, 'verify-synth')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'synth', scripts: { test: 'node check.js' } }))
    await writeFile(join(dir, 'tsconfig.json'), '{"compilerOptions":{}}')
    await writeFile(join(dir, 'index.ts'), 'export const one = 1\n')
    expect(detectVerifyCommands(dir).map((plan) => plan.label)).toEqual(['typecheck (tsc --noEmit)', 'test'])
    expect(detectVerifyCommands(dir)[0]!.command).toBe('bun x tsc --noEmit')

    // A declared typecheck script wins over the synthesized one.
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'synth', scripts: { typecheck: 'node check.js', test: 'node check.js' } }),
    )
    expect(detectVerifyCommands(dir).map((plan) => plan.label)).toEqual(['typecheck', 'test'])
  })

  test('falls back to test, then build, and uses the project package manager', async () => {
    const dir = join(root, 'verify-fallback')
    await mkdir(dir, { recursive: true })
    const setScripts = (scripts: Record<string, string>) =>
      writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fallback', scripts }))

    await setScripts({ test: 'node check.js', build: 'node check.js' })
    expect(detectVerifyCommand(dir)).toEqual({ command: 'bun run test', label: 'test' })

    await setScripts({ build: 'node check.js' })
    expect(detectVerifyCommand(dir)).toEqual({ command: 'bun run build', label: 'build' })

    await writeFile(join(dir, 'package-lock.json'), '{}')
    expect(detectVerifyCommand(dir)).toEqual({ command: 'npm run build', label: 'build' })
  })

  test('feeds a failed check back and reports success only after the fix', async () => {
    const dir = await makeProject('verify-fix')
    const events: AgentEvent[] = []
    const bus = new EventBus()
    bus.subscribe((event) => events.push(event))

    const run = new AgentRun({
      role: 'coding',
      task: 'Add app.js',
      workspace: dir,
      gateway: makeGateway([
        { toolCalls: [writeCall('w1', 'app.js', 'console.log(1)\n')] },
        { text: 'Added app.js' },
        { toolCalls: [writeCall('w2', 'fixed.txt', 'done\n')] },
        { text: 'Fixed the check' },
      ]),
      runner: new LocalCommandRunner({ cwd: dir, env: { PATH: process.env.PATH ?? '' } }),
      bus,
      autoApprove: true,
    })

    const result = await run.run()
    expect(result.status).toBe('success')
    expect(result.summary).toContain('Verified: bun run typecheck passed.')

    const checks = events.filter((event) => event.type === 'tool_result' && event.name === 'verify_project')
    expect(checks.map((event) => (event as { ok: boolean }).ok)).toEqual([false, true])
    // The failure text was handed back to the model before it fixed the cause.
    expect(
      provider.calls[2]!.messages.some(
        (message) => message.role === 'user' && message.content.includes('fixed.txt is missing'),
      ),
    ).toBe(true)
  })

  test('reports failure instead of success when the check never passes', async () => {
    const dir = await makeProject('verify-fail')
    const events: AgentEvent[] = []
    const bus = new EventBus()
    bus.subscribe((event) => events.push(event))

    const run = new AgentRun({
      role: 'coding',
      task: 'Add app.js',
      workspace: dir,
      gateway: makeGateway([
        { toolCalls: [writeCall('w3', 'app.js', 'console.log(2)\n')] },
        { text: 'Added app.js' },
        { text: 'I could not fix it' },
      ]),
      runner: new LocalCommandRunner({ cwd: dir, env: { PATH: process.env.PATH ?? '' } }),
      bus,
      autoApprove: true,
    })

    const result = await run.run()
    expect(result.status).toBe('failed')
    expect(result.summary).toContain('not complete')
    expect(result.summary).toContain('typecheck')
    expect(result.summary).toContain('fixed.txt is missing')
    expect(result.verification.verified).toBe(false)
    const finished = events.filter((event) => event.type === 'run_finished')
    expect(finished).toHaveLength(1)
    expect((finished[0] as { status: string }).status).toBe('failed')
    expect((finished[0] as { verified: boolean }).verified).toBe(false)
  })

  test('runs every declared check and marks the run verified', async () => {
    const dir = await makeProject('verify-multi')
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({
        name: 'multi',
        scripts: { typecheck: 'node check.js', test: 'node check.js', build: 'node check.js' },
      }),
    )
    expect(detectVerifyCommands(dir).map((plan) => plan.label)).toEqual(['typecheck', 'test', 'build'])

    const events: AgentEvent[] = []
    const bus = new EventBus()
    bus.subscribe((event) => events.push(event))

    const run = new AgentRun({
      role: 'coding',
      task: 'Add fixed.txt',
      workspace: dir,
      gateway: makeGateway([
        { toolCalls: [writeCall('m1', 'fixed.txt', 'done\n')] },
        { text: 'Added fixed.txt' },
      ]),
      runner: new LocalCommandRunner({ cwd: dir, env: { PATH: process.env.PATH ?? '' } }),
      bus,
      autoApprove: true,
    })

    const result = await run.run()
    expect(result.status).toBe('success')
    expect(result.verification).toEqual({ verified: true, checks: ['typecheck', 'test', 'build'] })
    expect(result.summary).toContain('Verified: bun run typecheck, bun run test, bun run build passed.')

    const checks = events.filter((event) => event.type === 'tool_result' && event.name === 'verify_project')
    expect(checks.map((event) => (event as { ok: boolean }).ok)).toEqual([true, true, true])
    const finished = events.find((event) => event.type === 'run_finished') as {
      verified?: boolean
      checks?: string[]
    }
    expect(finished.verified).toBe(true)
    expect(finished.checks).toEqual(['typecheck', 'test', 'build'])
  })

  test('runs each check in order and names the one that failed', async () => {
    const dir = await makeProject('verify-partial')
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'partial', scripts: { typecheck: 'node ok.js', test: 'node fail.js' } }),
    )
    await writeFile(join(dir, 'ok.js'), "console.log('typecheck ok')\n")
    await writeFile(join(dir, 'fail.js'), "console.error('unit test failed'); process.exit(1)\n")

    const events: AgentEvent[] = []
    const bus = new EventBus()
    bus.subscribe((event) => events.push(event))

    const run = new AgentRun({
      role: 'coding',
      task: 'Add fixed.txt',
      workspace: dir,
      gateway: makeGateway([
        { toolCalls: [writeCall('p1', 'fixed.txt', 'done\n')] },
        { text: 'Added fixed.txt' },
        { text: 'Still broken' },
      ]),
      runner: new LocalCommandRunner({ cwd: dir, env: { PATH: process.env.PATH ?? '' } }),
      bus,
      autoApprove: true,
    })

    const result = await run.run()
    expect(result.status).toBe('failed')
    expect(result.summary).toContain('not complete')
    expect(result.summary).toContain('test')
    expect(result.verification.verified).toBe(false)
    expect(result.verification.checks).toContain('test')

    const firstRound = events.filter(
      (event) =>
        event.type === 'tool_result' &&
        event.name === 'verify_project' &&
        event.callId.startsWith('verify_1_'),
    ) as Array<{ ok: boolean; callId: string }>
    expect(firstRound.map((event) => event.callId)).toEqual(['verify_1_typecheck', 'verify_1_test'])
    expect(firstRound.map((event) => event.ok)).toEqual([true, false])
  })

  test('skips verification when the run made no edits', async () => {
    const dir = await makeProject('verify-no-edits')
    const events: AgentEvent[] = []
    const bus = new EventBus()
    bus.subscribe((event) => events.push(event))

    const run = new AgentRun({
      role: 'coding',
      task: 'Explain the project',
      workspace: dir,
      gateway: makeGateway([{ text: 'This project has a check.js' }]),
      runner: new LocalCommandRunner({ cwd: dir, env: { PATH: process.env.PATH ?? '' } }),
      bus,
      autoApprove: true,
    })

    const result = await run.run()
    expect(result.status).toBe('success')
    expect(result.summary).toBe('This project has a check.js')
    expect(events.some((event) => event.type === 'tool_result' && event.name === 'verify_project')).toBe(false)
  })
})
describe('asking the user', () => {
  test('pauses on ask_user, resumes with the answer and continues the run', async () => {
    const bus = new EventBus()
    const events: AgentEvent[] = []
    bus.subscribe((event) => events.push(event))

    const run = new AgentRun({
      role: 'coding',
      task: 'Pick a theme',
      workspace: root,
      gateway: makeGateway([
        {
          toolCalls: [
            {
              id: 'q1',
              type: 'function',
              function: {
                name: 'ask_user',
                arguments: JSON.stringify({ question: 'Light or dark?', options: ['Light', 'Dark'] }),
              },
            },
          ],
        },
        { text: 'Went with dark' },
      ]),
      runner: new LocalCommandRunner({ cwd: root }),
      bus,
      autoApprove: true,
    })

    const running = run.run()
    const question = (await waitFor(events, 'question_required')) as unknown as {
      callId: string
      question: string
      options: string[]
    }
    expect(question.question).toBe('Light or dark?')
    expect(question.options).toEqual(['Light', 'Dark'])
    expect(run.resolveQuestion(question.callId, 'Dark')).toBe(true)
    expect(run.resolveQuestion(question.callId, 'Light')).toBe(false)

    const result = await running
    expect(result.status).toBe('success')
    expect(result.summary).toContain('Went with dark')
    const toolMessage = provider.calls[1]!.messages.find((message) => message.role === 'tool')
    expect(toolMessage?.content).toContain('User answered: Dark')
    expect(events.some((event) => event.type === 'question_answered')).toBe(true)
  })

  test('cancelling answers a pending question with null so the run can stop', async () => {
    const bus = new EventBus()
    const events: AgentEvent[] = []
    bus.subscribe((event) => events.push(event))

    const run = new AgentRun({
      role: 'coding',
      task: 'Pick a theme',
      workspace: root,
      gateway: makeGateway([
        {
          toolCalls: [
            {
              id: 'q2',
              type: 'function',
              function: { name: 'ask_user', arguments: JSON.stringify({ question: 'Which one?' }) },
            },
          ],
        },
      ]),
      runner: new LocalCommandRunner({ cwd: root }),
      bus,
      autoApprove: true,
    })

    const running = run.run()
    await waitFor(events, 'question_required')
    run.cancel()
    const result = await running
    expect(result.status).toBe('cancelled')
  })
})

describe('visual verification', () => {
  test('marks the run unverified when a capture differs from its baseline', async () => {
    const run = new AgentRun({
      role: 'coding',
      task: 'Check the pricing page',
      workspace: root,
      gateway: makeGateway([
        {
          toolCalls: [
            {
              id: 'vis1',
              type: 'function',
              function: { name: 'preview', arguments: JSON.stringify({ path: '/pricing' }) },
            },
          ],
        },
        { text: 'Checked the page' },
      ]),
      runner: new LocalCommandRunner({ cwd: root }),
      autoApprove: true,
      capturePreview: async () => ({
        url: 'http://127.0.0.1:9/pricing',
        title: 'Pricing',
        viewport: { width: 1280, height: 800 },
        document: { width: 1280, height: 900 },
        console: [],
        failedRequests: [],
        overflow: [],
        brokenImages: [],
        text: 'Plans',
        visual: { status: 'changed', changedPercent: 9.9, baselineAt: 1 },
      }),
    })

    const result = await run.run()
    expect(result.status).toBe('success')
    expect(result.verification.verified).toBe(false)
    expect(result.verification.checks.some((check) => check.startsWith('visual:'))).toBe(true)
    expect(result.summary).toContain('Visual changes against the stored baselines')
  })
})

describe('vision previews', () => {
  const png = 'iVBORw0KGgoAAAANSUhEUg=='
  const snapshot = {
    url: 'http://127.0.0.1:9/',
    title: 'Demo',
    viewport: { width: 1280, height: 800 },
    document: { width: 1280, height: 2400 },
    screenshotPath: '/tmp/adnova/preview-1.png',
    screenshotUrl: '/api/projects/p1/screenshots/preview-1.png',
    screenshot: { mimeType: 'image/png', base64: png },
    bytes: 2048,
    console: [{ level: 'error' as const, text: 'Uncaught TypeError: boom' }],
    failedRequests: [{ url: '/api/plans', status: 500 }],
    overflow: ['div.plans spans x=0..1400 of 1280px'],
    brokenImages: [],
    text: 'Plans',
  }

  function previewCall(id: string) {
    return {
      id,
      type: 'function' as const,
      function: { name: 'preview', arguments: JSON.stringify({ path: '/' }) },
    }
  }

  test('attaches the capture as a user image when the model supports vision', async () => {
    const visionProvider = new MockProvider('mock', [
      { toolCalls: [previewCall('pv1')] },
      { text: 'Checked the screenshot' },
    ])
    const visionGateway = new ModelGateway({
      models: defaultModelsFor({
        id: 'mock',
        kind: 'mock',
        label: 'Mock vision',
        baseUrl: 'mock://local',
        enabled: true,
        models: [{ name: 'mock-vision', supportsVision: true }],
      }),
      providers: [visionProvider],
      spendLimitUsd: 0,
    })

    const run = new AgentRun({
      role: 'coding',
      task: 'Check the page visually',
      workspace: root,
      gateway: visionGateway,
      runner: new LocalCommandRunner({ cwd: root }),
      autoApprove: true,
      capturePreview: async () => snapshot,
    })

    const result = await run.run()
    expect(result.status).toBe('success')

    const followUp = visionProvider.calls[1]!
    const attached = followUp.messages.filter((message) => message.images?.length)
    expect(attached).toHaveLength(1)
    expect(attached[0]!.role).toBe('user')
    expect(attached[0]!.images).toEqual([{ mimeType: 'image/png', base64: png }])
    // The text findings still travel alongside the image.
    const toolMessage = followUp.messages.find((message) => message.role === 'tool')
    expect(toolMessage?.content).toContain('Uncaught TypeError: boom')
    expect(toolMessage?.content).toContain('Screenshot view: /api/projects/p1/screenshots/preview-1.png')
  })

  test('leaves text-only models on the console and layout findings', async () => {
    const run = new AgentRun({
      role: 'coding',
      task: 'Check the page',
      workspace: root,
      gateway: makeGateway([{ toolCalls: [previewCall('pv2')] }, { text: 'Checked' }]),
      runner: new LocalCommandRunner({ cwd: root }),
      autoApprove: true,
      capturePreview: async () => snapshot,
    })

    expect((await run.run()).status).toBe('success')
    const followUp = provider.calls[1]!
    expect(followUp.messages.some((message) => message.images?.length)).toBe(false)
    expect(followUp.messages.find((message) => message.role === 'tool')?.content).toContain(
      'Console: 1 error(s), 0 warning(s)',
    )
  })
})

async function waitFor(events: AgentEvent[], type: string, timeoutMs = 4000): Promise<AgentEvent> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const found = events.find((event) => event.type === type)
    if (found) return found
    await Bun.sleep(10)
  }
  throw new Error(`Timed out waiting for event ${type}`)
}

async function waitForRun(
  orchestrator: AgentOrchestrator,
  runId: string,
  timeoutMs = 8000,
): Promise<NonNullable<ReturnType<AgentOrchestrator['getRun']>>> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const run = orchestrator.getRun(runId)
    if (run && ['success', 'failed', 'cancelled'].includes(run.status)) return run
    await Bun.sleep(15)
  }
  throw new Error('Timed out waiting for the orchestrated run')
}
