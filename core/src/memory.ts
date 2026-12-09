/**
 * Persistent, human-readable project memory shared by every agent run.
 *
 * It lives in the workspace as AGENT_MEMORY.md so the user can read and edit
 * it, and so it survives server restarts with the project. The run context
 * injects it before the task, and each finished run appends an outcome.
 */

export const MEMORY_FILE = 'AGENT_MEMORY.md'
export const MEMORY_MAX_CHARS = 6000

export interface ProjectMemory {
  /** Work that is finished and must not be redone. */
  done: string[]
  /** Work that is still required. */
  next: string[]
  /** Durable decisions, conventions and constraints. */
  decisions: string[]
  /** One line per finished run, newest last. */
  runs: string[]
}

export interface MemoryEntryInput {
  done?: string[]
  next?: string[]
  decisions?: string[]
}

export interface RunMemoryEntry extends MemoryEntryInput {
  runId?: string
  status: 'success' | 'failed' | 'cancelled'
  task: string
  summary?: string
  verified?: boolean
  at?: number
}

const CAPS: Record<keyof ProjectMemory, number> = {
  done: 40,
  next: 40,
  decisions: 30,
  runs: 25,
}

const SECTION_FOR: Record<string, keyof ProjectMemory> = {
  done: 'done',
  completed: 'done',
  finished: 'done',
  'what is done': 'done',
  next: 'next',
  todo: 'next',
  'to do': 'next',
  'next steps': 'next',
  remaining: 'next',
  'in progress': 'next',
  decisions: 'decisions',
  notes: 'decisions',
  'key decisions': 'decisions',
  conventions: 'decisions',
  'run log': 'runs',
  runs: 'runs',
  'recent runs': 'runs',
}

export function emptyMemory(): ProjectMemory {
  return { done: [], next: [], decisions: [], runs: [] }
}

function clean(value: unknown): string {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400)
}

/** Removes a markdown bullet and an optional task checkbox. */
function bulletText(line: string): string {
  return clean(line.replace(/^\s*[-*+]\s+/, '').replace(/^\[[ xX]\]\s*/, ''))
}

/** Dedupe key ignores the leading date so re-recording an item is a no-op. */
function entryKey(value: string): string {
  return bulletText(value)
    .replace(/^\[\d{4}-\d{2}-\d{2}\]\s*/, '')
    .toLowerCase()
}

function pushUnique(list: string[], value: string, max: number): void {
  const text = bulletText(value)
  if (!text) return
  const key = entryKey(text)
  if (list.some((item) => entryKey(item) === key)) return
  list.push(text)
  if (list.length > max) list.splice(0, list.length - max)
}

function sectionFor(line: string): keyof ProjectMemory | null {
  const match = /^#{2,3}\s+(.+?)\s*$/.exec(line)
  if (!match) return null
  const label = match[1]!
    .toLowerCase()
    .replace(/[^a-z ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return SECTION_FOR[label] ?? null
}

/** Parses the markdown memory file. Unknown sections and prose are ignored. */
export function parseMemory(text: string | null | undefined): ProjectMemory {
  const memory = emptyMemory()
  if (!text) return memory
  let section: keyof ProjectMemory | null = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd()
    if (/^\s*#{2,3}\s+/.test(line)) {
      section = sectionFor(line)
      continue
    }
    if (!section) continue
    if (!/^\s*[-*+]\s+/.test(line)) continue
    const value = bulletText(line)
    if (!value) continue
    pushUnique(memory[section], value, CAPS[section])
  }
  return memory
}

/** Appends durable entries, keeping the newest values within each cap. */
export function applyMemoryEntries(
  memory: ProjectMemory,
  input: MemoryEntryInput,
  at = Date.now(),
): ProjectMemory {
  const stamp = new Date(at).toISOString().slice(0, 10)
  const next: ProjectMemory = {
    done: [...memory.done],
    next: [...memory.next],
    decisions: [...memory.decisions],
    runs: [...memory.runs],
  }
  for (const item of input.done ?? []) {
    const text = clean(item).replace(/^\[\d{4}-\d{2}-\d{2}\]\s*/, '')
    pushUnique(next.done, `[${stamp}] ${text}`, CAPS.done)
  }
  for (const item of input.next ?? []) pushUnique(next.next, item, CAPS.next)
  for (const item of input.decisions ?? []) pushUnique(next.decisions, item, CAPS.decisions)
  return next
}

/**
 * Records one finished run: successful subtasks become Done, failed or
 * cancelled ones become Next, and the run itself is appended to the log.
 * Re-recording the same runId is ignored so a retried event cannot duplicate.
 */
export function recordRun(memory: ProjectMemory, entry: RunMemoryEntry): ProjectMemory {
  const reference = entry.runId ? `(${entry.runId})` : ''
  if (reference && memory.runs.some((line) => line.includes(reference))) return memory
  const at = entry.at ?? Date.now()
  const stamp = new Date(at).toISOString().slice(0, 10)
  const updated = applyMemoryEntries(memory, { done: entry.done, next: entry.next }, at)
  const task = clean(entry.task).slice(0, 160)
  const summary = clean(entry.summary).slice(0, 280)
  const verified = entry.verified === true ? ' · verified' : entry.verified === false ? ' · unverified' : ''
  const line =
    `${stamp} ${entry.status} — ${task ? `"${task}"` : 'run'}` +
    `${summary ? ` — ${summary}` : ''}${verified}${reference ? ` ${reference}` : ''}`
  const runs = [...updated.runs, line]
  if (runs.length > CAPS.runs) runs.splice(0, runs.length - CAPS.runs)
  return { ...updated, runs }
}

function renderSection(title: string, items: string[], bullet = (item: string) => `- ${item}`): string[] {
  if (!items.length) return [`## ${title}`, '', '_Nothing recorded yet._', '']
  return [`## ${title}`, ...items.map(bullet), '']
}

/** Renders the canonical markdown file, bounded to keep future prompts small. */
export function renderMemory(memory: ProjectMemory): string {
  return [
    '# Agent memory',
    '',
    '<!-- Maintained by AD NOVA so the agent remembers work across runs.',
    '     The agent can update this file with the remember tool.',
    '     Completed items are done; Next items are still required. -->',
    '',
    ...renderSection('Done', memory.done),
    ...renderSection('Next', memory.next, (item) => `- [ ] ${item}`),
    ...renderSection('Decisions', memory.decisions),
    ...renderSection('Run log', memory.runs),
  ].join('\n')
}

/**
 * Builds the block injected into every run. Kept compact so it cannot crowd
 * out the project context, and explicit that completed work is already done.
 */
export function memoryPrompt(
  memory: ProjectMemory,
  options: { maxChars?: number } = {},
): string {
  const limit = options.maxChars ?? MEMORY_MAX_CHARS
  const hasAny =
    memory.done.length > 0 ||
    memory.next.length > 0 ||
    memory.decisions.length > 0 ||
    memory.runs.length > 0
  if (!hasAny) {
    return [
      '## Persistent workspace memory',
      'No work has been recorded for this project yet. As you work, use the `remember` tool to record completed work, remaining work and important decisions. This memory is injected into every future run.',
    ].join('\n')
  }
  const parts = [
    '## Persistent workspace memory',
    'This memory survives across runs. Completed items are already done — do not redo them. Pick up the Next items before starting unrelated work. Update this memory with the `remember` tool when you finish something or discover work that remains.',
    memory.done.length ? `### Done\n${memory.done.map((item) => `- ${item}`).join('\n')}` : '',
    memory.next.length ? `### Next\n${memory.next.map((item) => `- [ ] ${item}`).join('\n')}` : '',
    memory.decisions.length
      ? `### Decisions\n${memory.decisions.map((item) => `- ${item}`).join('\n')}`
      : '',
    memory.runs.length ? `### Recent runs\n${memory.runs.map((item) => `- ${item}`).join('\n')}` : '',
  ].filter(Boolean)
  const text = parts.join('\n\n')
  return text.length > limit ? `${text.slice(0, Math.max(0, limit - 40))}\n… (memory truncated)` : text
}

export function memoryPromptFromText(
  text: string | null | undefined,
  options: { maxChars?: number } = {},
): string {
  return memoryPrompt(parseMemory(text), options)
}
