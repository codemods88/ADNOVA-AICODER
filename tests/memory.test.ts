import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MEMORY_FILE,
  ToolRegistry,
  applyMemoryEntries,
  emptyMemory,
  memoryPrompt,
  memoryPromptFromText,
  parseMemory,
  recordRun,
  renderMemory,
  type ToolCall,
  type ToolHost,
} from '@adnova/core'
import { WorkspaceMemory } from '../server/src/memory'

describe('workspace memory', () => {
  test('parses and renders the canonical markdown file', () => {
    const memory = {
      done: ['[2026-12-09] Created the API'],
      next: ['Add authentication'],
      decisions: ['Use SQLite'],
      runs: ['2026-12-09 success — "Build API" — done (arun_1)'],
    }
    const text = renderMemory(memory)
    expect(text).toContain(`# Agent memory`)
    expect(text).toContain('## Done')
    expect(text).toContain('- [ ] Add authentication')
    expect(parseMemory(text)).toEqual(memory)
  })

  test('ignores prose and placeholder lines', () => {
    const parsed = parseMemory(
      [
        '# Notes',
        'This is not a section.',
        '## Done',
        'All good.',
        '- Shipped the dashboard',
        '## Next',
        '- [ ] Write tests',
      ].join('\n'),
    )
    expect(parsed.done).toEqual(['Shipped the dashboard'])
    expect(parsed.next).toEqual(['Write tests'])
    expect(parsed.decisions).toEqual([])
  })

  test('dedupes entries and keeps each section bounded', () => {
    let memory = emptyMemory()
    for (let index = 0; index < 50; index++) {
      memory = applyMemoryEntries(memory, { done: [`item ${index}`] }, Date.UTC(2026, 0, 1))
    }
    memory = applyMemoryEntries(memory, { done: ['item 49'] }, Date.UTC(2026, 0, 1))
    expect(memory.done).toHaveLength(40)
    expect(memory.done.filter((item) => item.endsWith('item 49'))).toHaveLength(1)
  })

  test('records successful and unfinished subtasks in the right sections', () => {
    const memory = recordRun(emptyMemory(), {
      runId: 'arun_1',
      status: 'success',
      task: 'Build the settings page',
      summary: 'Settings page built and verified.',
      verified: true,
      done: ['Create settings form (frontend)'],
      next: ['Wire the save endpoint (backend)'],
      at: Date.UTC(2026, 11, 9, 12, 0, 0),
    })
    expect(memory.done).toEqual(['[2026-12-09] Create settings form (frontend)'])
    expect(memory.next).toEqual(['Wire the save endpoint (backend)'])
    expect(memory.runs[0]).toContain('success')
    expect(memory.runs[0]).toContain('verified')
    expect(memory.runs[0]).toContain('(arun_1)')
  })

  test('does not record the same run twice', () => {
    const entry = {
      runId: 'arun_2',
      status: 'failed' as const,
      task: 'Fix the build',
      summary: 'Build still fails.',
    }
    const first = recordRun(emptyMemory(), entry)
    const second = recordRun(first, entry)
    expect(second).toBe(first)
    expect(first.runs).toHaveLength(1)
  })

  test('the injected prompt tells the agent what is done and next', () => {
    const prompt = memoryPrompt({
      done: ['[2026-12-09] Created the API'],
      next: ['Add authentication'],
      decisions: ['Use SQLite'],
      runs: ['2026-12-09 success — "Build API"'],
    })
    expect(prompt).toContain('## Persistent workspace memory')
    expect(prompt).toContain('do not redo')
    expect(prompt).toContain('### Done')
    expect(prompt).toContain('Created the API')
    expect(prompt).toContain('Add authentication')
    expect(prompt).toContain('Use SQLite')
  })

  test('the prompt is bounded and handles an empty project', () => {
    const empty = memoryPromptFromText('')
    expect(empty).toContain('No work has been recorded')
    const long = memoryPrompt(
      {
        done: Array.from({ length: 40 }, (_, index) => `done ${index} ${'x'.repeat(200)}`),
        next: [],
        decisions: [],
        runs: [],
      },
      { maxChars: 500 },
    )
    expect(long.length).toBeLessThanOrEqual(500)
    expect(long).toContain('memory truncated')
  })

  test('remember tool passes entries to the host and reports the count', async () => {
    const saved: Array<Record<string, unknown>> = []
    const registry = new ToolRegistry()
    const call: ToolCall = {
      id: 'call_remember',
      type: 'function',
      function: {
        name: 'remember',
        arguments: JSON.stringify({
          done: ['Wrote the API'],
          next: ['Add tests'],
          decisions: ['Use SQLite'],
        }),
      },
    }
    const host: ToolHost = {
      workspace: process.cwd(),
      runner: { run: async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 0, timedOut: false, oom: false }) },
      requestApproval: async () => true,
      remember: async (entry) => {
        saved.push(entry as unknown as Record<string, unknown>)
      },
    }
    const result = await registry.execute(call, host)
    expect(result.ok).toBe(true)
    expect(result.output).toContain('1 done')
    expect(result.output).toContain('1 next')
    expect(saved).toEqual([{ done: ['Wrote the API'], next: ['Add tests'], decisions: ['Use SQLite'] }])
  })

  test('remember tool refuses when no memory store is attached', async () => {
    const registry = new ToolRegistry()
    const call: ToolCall = {
      id: 'call_remember',
      type: 'function',
      function: { name: 'remember', arguments: JSON.stringify({ next: ['Do it'] }) },
    }
    const result = await registry.execute(call, {
      workspace: process.cwd(),
      runner: { run: async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 0, timedOut: false, oom: false }) },
      requestApproval: async () => true,
    })
    expect(result.ok).toBe(false)
    expect(result.blocked).toBe(true)
  })

  test('the memory file name is stable', () => {
    expect(MEMORY_FILE).toBe('AGENT_MEMORY.md')
  })
})

describe('WorkspaceMemory store', () => {
  test('serialises concurrent updates and persists the markdown file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'adnova-memory-'))
    try {
      const memory = new WorkspaceMemory(
        () => dir,
        () => join(dir, '.adnova', 'memory'),
      )
      await Promise.all([
        memory.remember('prj_1', { done: ['Created the API'] }),
        memory.remember('prj_1', { next: ['Add authentication'] }),
        memory.recordRun('prj_1', {
          runId: 'arun_store',
          status: 'success',
          task: 'Build the API',
          summary: 'API built.',
          done: ['Create health route (backend)'],
        }),
      ])
      const text = await memory.read('prj_1')
      expect(text).toContain('Created the API')
      expect(text).toContain('Add authentication')
      expect(text).toContain('Create health route (backend)')
      expect(text).toContain('(arun_store)')

      const prompt = await memory.prompt('prj_1')
      expect(prompt).toContain('### Done')
      expect(prompt).toContain('### Next')
      expect(prompt).toContain('Add authentication')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
