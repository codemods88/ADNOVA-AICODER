import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  MEMORY_FILE,
  applyMemoryEntries,
  memoryPrompt,
  parseMemory,
  recordRun,
  renderMemory,
  type MemoryEntryInput,
  type ProjectMemory,
  type RunMemoryEntry,
} from '@adnova/core'

/**
 * Reads and writes the per-project AGENT_MEMORY.md file. Writes are serialised
 * per project so concurrent runs cannot clobber each other's entries.
 *
 * Memory lives outside the workspace (under .adnova/memory/) so it never
 * appears in the Explorer or clutters the user's project files.
 */
export class WorkspaceMemory {
  private queues = new Map<string, Promise<unknown>>()

  constructor(
    private readonly rootFor: (projectId: string) => string,
    private readonly memoryRootFor: (projectId: string) => string,
  ) {}

  pathFor(projectId: string): string {
    return join(this.memoryRootFor(projectId), MEMORY_FILE)
  }

  async read(projectId: string): Promise<string> {
    try {
      return await readFile(this.pathFor(projectId), 'utf8')
    } catch {
      return ''
    }
  }

  /** Returns the compact memory block injected into every run. */
  async prompt(projectId: string, maxChars = 6000): Promise<string> {
    return memoryPrompt(parseMemory(await this.read(projectId)), { maxChars })
  }

  async memory(projectId: string): Promise<ProjectMemory> {
    return parseMemory(await this.read(projectId))
  }

  /** Appends explicit done/next/decision entries from the `remember` tool. */
  async remember(projectId: string, entry: MemoryEntryInput): Promise<void> {
    await this.update(projectId, (memory) => applyMemoryEntries(memory, entry))
  }

  /** Records the outcome of a finished run, its subtasks and verification. */
  async recordRun(projectId: string, entry: RunMemoryEntry): Promise<void> {
    await this.update(projectId, (memory) => recordRun(memory, entry))
  }

  /** Clears all project memory entries. */
  async clear(projectId: string): Promise<void> {
    try {
      await rm(this.pathFor(projectId))
    } catch {
      /* file may not exist */
    }
  }

  private async update(
    projectId: string,
    mutate: (memory: ProjectMemory) => ProjectMemory,
  ): Promise<void> {
    const previous = this.queues.get(projectId) ?? Promise.resolve()
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        const current = parseMemory(await this.read(projectId))
        const updated = mutate(current)
        // `recordRun` returns the same object when the run was already recorded.
        if (updated === current) return
        const root = this.memoryRootFor(projectId)
        await mkdir(root, { recursive: true })
        await writeFile(this.pathFor(projectId), renderMemory(updated), 'utf8')
      })
    this.queues.set(projectId, next)
    try {
      await next
    } finally {
      if (this.queues.get(projectId) === next) this.queues.delete(projectId)
    }
  }
}
