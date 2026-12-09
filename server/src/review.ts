import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import {
  PatchError,
  applyHunks,
  assertNoSymlinkEscape,
  fileDiff,
  findGit,
  parseUnifiedDiff,
  resolveInside,
} from '@adnova/core'
import type { PatchHunk } from '@adnova/core'

/** Dirs that are dependencies or build output, never part of a review. */
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  '.next',
  '.turbo',
  '.cache',
  'coverage',
  '.output',
])

const MAX_FILES = 2000
const MAX_FILE_BYTES = 512 * 1024
const MAX_TOTAL_BYTES = 32 * 1024 * 1024

export class ReviewError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

export interface ReviewHunk {
  index: number
  header: string
  lines: string[]
  added: number
  removed: number
}

export interface ReviewFile {
  path: string
  status: 'added' | 'modified' | 'deleted'
  /** Changes if the file is touched again, so a stale review is refused. */
  hash: string
  diff: string
  hunks: ReviewHunk[]
}

export interface ReviewDecision {
  path: string
  hash: string
  /** Hunk indexes to keep; every other hunk is reverted. */
  accepted: number[]
}

interface Manifest {
  runId: string
  createdAt: number
  files: string[]
  skipped: number
  disabled?: string
}

interface Tree {
  files: Map<string, string>
  /** Binary or oversized paths, which cannot be reviewed hunk by hunk. */
  ignored: Set<string>
  skipped: number
  tooLarge: boolean
}

/**
 * Run-scoped change review. A checkpoint copies the project's text files before
 * a run starts; after it finishes the cumulative diff can be split into hunks
 * and applied or reverted per hunk with the same patch machinery the agent uses.
 */
export class RunReviews {
  constructor(private root: string) {}

  private dir(runId: string): string {
    return join(this.root, runId)
  }

  private beforePath(runId: string, path: string): string {
    return join(this.dir(runId), 'before', path)
  }

  /** Snapshots the workspace before a run. Never throws for a normal project. */
  async checkpoint(runId: string, workspace: string): Promise<boolean> {
    const tree = await readTree(workspace)
    const dir = this.dir(runId)
    const manifest: Manifest = {
      runId,
      createdAt: Date.now(),
      files: [],
      skipped: tree.skipped,
    }
    if (tree.tooLarge) {
      manifest.disabled = 'This project has too many files to snapshot for review (limit 2000).'
    } else {
      for (const [path, content] of tree.files) {
        const target = this.beforePath(runId, path)
        await mkdir(dirname(target), { recursive: true, mode: 0o700 })
        await writeFile(target, content)
        manifest.files.push(path)
      }
    }
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
    return !manifest.disabled
  }

  private async manifest(runId: string): Promise<Manifest | null> {
    try {
      const parsed = JSON.parse(await readFile(join(this.dir(runId), 'manifest.json'), 'utf8')) as Manifest
      return Array.isArray(parsed.files) ? parsed : null
    } catch {
      return null
    }
  }

  /** Cumulative diff of the run's changes, split into per-hunk decisions. */
  async diff(
    runId: string,
    workspace: string,
  ): Promise<{ available: boolean; reason?: string; files: ReviewFile[] }> {
    const manifest = await this.manifest(runId)
    if (!manifest) return { available: false, reason: 'No review was recorded for this run.', files: [] }
    if (manifest.disabled) return { available: false, reason: manifest.disabled, files: [] }

    const current = await readTree(workspace)
    if (current.tooLarge) {
      return { available: false, reason: 'This project has too many files to diff for review.', files: [] }
    }
    const before = new Map<string, string>()
    for (const path of manifest.files) {
      before.set(path, await readFile(this.beforePath(runId, path), 'utf8'))
    }

    const paths = new Set([...before.keys(), ...current.files.keys()])
    const files: ReviewFile[] = []
    for (const path of [...paths].sort()) {
      const beforeText = before.get(path) ?? null
      const afterText = current.files.get(path) ?? null
      if (beforeText === afterText) continue
      // A file that became binary or too large cannot be reviewed hunk by hunk.
      if (current.ignored.has(path)) continue

      const status: ReviewFile['status'] =
        beforeText === null ? 'added' : afterText === null ? 'deleted' : 'modified'
      const hunks =
        status === 'modified'
          ? await modifiedHunks(path, beforeText!, afterText!, this.beforePath(runId, path))
          : syntheticHunks(status, (beforeText ?? afterText)!)
      if (!hunks.length) continue
      const diff = renderDiff(path, status, hunks)
      files.push({
        path,
        status,
        hash: createHash('sha256').update(diff).digest('hex').slice(0, 16),
        diff,
        hunks: hunks.map((hunk, index) => ({
          index,
          header: hunk.header,
          lines: hunk.lines,
          added: hunk.lines.filter((line) => line.startsWith('+')).length,
          removed: hunk.lines.filter((line) => line.startsWith('-')).length,
        })),
      })
    }
    return { available: true, files }
  }

  /**
   * Applies per-hunk decisions: accepted hunks are kept, the rest are reverted
   * to the checkpointed content. A changed file is refused rather than guessed.
   */
  async apply(
    runId: string,
    workspace: string,
    decisions: ReviewDecision[],
  ): Promise<{ kept: number; reverted: number; files: string[]; remaining: number }> {
    const review = await this.diff(runId, workspace)
    if (!review.available) throw new ReviewError(review.reason ?? 'No review available.', 404)
    const byPath = new Map(review.files.map((file) => [file.path, file]))
    const decided = new Set<string>()
    let kept = 0
    let reverted = 0

    for (const decision of decisions) {
      const file = byPath.get(decision.path)
      if (!file) continue
      if (decision.hash !== file.hash) {
        throw new ReviewError(`${file.path} changed since it was reviewed; reload and review again.`, 409)
      }
      const target = resolveInside(workspace, file.path)
      assertNoSymlinkEscape(workspace, target)
      const accepted = new Set(
        decision.accepted.filter((index) => Number.isInteger(index) && index >= 0 && index < file.hunks.length),
      )
      decided.add(file.path)

      if (file.status === 'added') {
        if (accepted.has(0)) {
          kept += 1
        } else {
          await unlink(target).catch(() => undefined)
          reverted += 1
        }
        continue
      }

      const before = await readFile(this.beforePath(runId, file.path), 'utf8')
      if (file.status === 'deleted') {
        if (!accepted.has(0)) {
          await mkdir(dirname(target), { recursive: true, mode: 0o700 })
          await writeFile(target, before)
          reverted += 1
        } else {
          kept += 1
        }
        continue
      }

      const hunks = await modifiedHunks(file.path, before, await readFile(target, 'utf8'), this.beforePath(runId, file.path))
      const selected = hunks.filter((_, index) => accepted.has(index))
      let content: string
      if (selected.length === hunks.length) {
        content = await readFile(target, 'utf8')
      } else if (selected.length === 0) {
        content = before
      } else {
        try {
          content = applyHunks(before, selected, file.path)
        } catch (err) {
          if (err instanceof PatchError) {
            throw new ReviewError(`${file.path}: ${err.message}`, 409)
          }
          throw err
        }
      }
      await mkdir(dirname(target), { recursive: true, mode: 0o700 })
      await writeFile(target, content)
      kept += selected.length
      reverted += hunks.length - selected.length
    }

    const remaining = review.files.filter((file) => !decided.has(file.path)).length
    return { kept, reverted, files: [...decided], remaining }
  }

  /**
   * Puts the workspace back to the checkpoint taken before the run: edited and
   * deleted files are restored, and text files the run added are removed.
   */
  async restore(runId: string, workspace: string): Promise<{ restored: number; removed: number }> {
    const manifest = await this.manifest(runId)
    if (!manifest) throw new ReviewError('No checkpoint was recorded for this run.', 404)
    if (manifest.disabled) throw new ReviewError(manifest.disabled, 409)

    const before = new Map<string, string>()
    for (const path of manifest.files) {
      before.set(path, await readFile(this.beforePath(runId, path), 'utf8'))
    }
    const current = await readTree(workspace)
    if (current.tooLarge) {
      throw new ReviewError('This project has too many files to restore from the checkpoint.', 409)
    }

    let restored = 0
    for (const [path, content] of before) {
      if (current.files.get(path) === content) continue
      const target = resolveInside(workspace, path)
      assertNoSymlinkEscape(workspace, target)
      await mkdir(dirname(target), { recursive: true, mode: 0o700 })
      await writeFile(target, content)
      restored += 1
    }

    let removed = 0
    for (const path of current.files.keys()) {
      if (before.has(path)) continue
      const target = resolveInside(workspace, path)
      assertNoSymlinkEscape(workspace, target)
      await unlink(target).catch(() => undefined)
      removed += 1
    }
    return { restored, removed }
  }

  /** Drops checkpoints that were never reviewed so the data dir stays small. */
  async prune(maxAgeMs = 7 * 86_400_000): Promise<void> {
    let entries: string[]
    try {
      entries = await readdir(this.root)
    } catch {
      return
    }
    for (const entry of entries) {
      const info = await stat(join(this.root, entry)).catch(() => null)
      if (info?.isDirectory() && Date.now() - info.mtimeMs > maxAgeMs) {
        await rm(join(this.root, entry), { recursive: true, force: true }).catch(() => undefined)
      }
    }
  }
}

async function readTree(root: string): Promise<Tree> {
  const files = new Map<string, string>()
  const ignored = new Set<string>()
  let skipped = 0
  let total = 0
  let tooLarge = false

  const walk = async (dir: string): Promise<void> => {
    if (tooLarge) return
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (tooLarge) return
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        await walk(join(dir, entry.name))
        continue
      }
      if (!entry.isFile()) continue
      if (files.size >= MAX_FILES) {
        tooLarge = true
        return
      }
      const absolute = join(dir, entry.name)
      const info = await stat(absolute).catch(() => null)
      const relativePath = relative(root, absolute).split('\\').join('/')
      if (!info || info.size > MAX_FILE_BYTES) {
        ignored.add(relativePath)
        skipped += 1
        continue
      }
      const buffer = await readFile(absolute).catch(() => null)
      if (!buffer) continue
      if (buffer.includes(0)) {
        ignored.add(relativePath)
        skipped += 1
        continue
      }
      total += buffer.byteLength
      if (total > MAX_TOTAL_BYTES) {
        tooLarge = true
        return
      }
      files.set(relativePath, buffer.toString('utf8'))
    }
  }

  await walk(root)
  return { files, ignored, skipped, tooLarge }
}

async function gitHunks(beforePath: string, afterPath: string): Promise<PatchHunk[] | null> {
  const git = findGit() ?? 'git'
  try {
    const proc = Bun.spawn(
      [git, 'diff', '--no-index', '--no-color', '--unified=3', '--', beforePath, afterPath],
      { stdout: 'pipe', stderr: 'ignore' },
    )
    const output = await new Response(proc.stdout).text()
    const code = await proc.exited
    // git diff --no-index exits 1 when there are differences.
    if (code !== 0 && code !== 1) return null
    return parseUnifiedDiff(output)[0]?.hunks ?? null
  } catch {
    return null
  }
}

async function modifiedHunks(
  path: string,
  before: string,
  after: string,
  beforeFile: string,
): Promise<PatchHunk[]> {
  try {
    const target = await currentFileFor(beforeFile, path, after)
    const hunks = await gitHunks(beforeFile, target)
    if (hunks?.length) return hunks
  } catch {
    /* fall back to the single-hunk renderer below */
  }
  return parseUnifiedDiff(fileDiff(path, before, after)).flatMap((entry) => entry.hunks)
}

/** A throwaway "after" file so git can diff two paths; cached per content hash. */
const afterFiles = new Map<string, string>()
async function currentFileFor(beforeFile: string, path: string, after: string): Promise<string> {
  const key = createHash('sha256').update(after).digest('hex').slice(0, 16)
  const cached = afterFiles.get(key)
  if (cached) return cached
  const target = join(dirname(beforeFile), `..`, 'after', `${key}.txt`)
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  await writeFile(target, after)
  afterFiles.set(key, target)
  return target
}

function syntheticHunks(status: 'added' | 'deleted', content: string): PatchHunk[] {
  const lines = content.split('\n')
  if (lines.at(-1) === '') lines.pop()
  if (!lines.length) return []
  return status === 'added'
    ? [{ header: `@@ -0,0 +1,${lines.length} @@`, oldStart: 0, lines: lines.map((line) => `+${line}`) }]
    : [{ header: `@@ -1,${lines.length} +0,0 @@`, oldStart: 1, lines: lines.map((line) => `-${line}`) }]
}

function renderDiff(path: string, status: ReviewFile['status'], hunks: PatchHunk[]): string {
  const header =
    status === 'added'
      ? [`--- /dev/null`, `+++ b/${path}`]
      : status === 'deleted'
        ? [`--- a/${path}`, `+++ /dev/null`]
        : [`--- a/${path}`, `+++ b/${path}`]
  return [...header, ...hunks.flatMap((hunk) => [hunk.header, ...hunk.lines])].join('\n')
}
