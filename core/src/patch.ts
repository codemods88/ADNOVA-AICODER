/** Unified-diff parsing and application for targeted, reviewable edits. */

export interface PatchHunk {
  header: string
  oldStart: number
  /** Raw diff lines, each prefixed with " ", "+" or "-". */
  lines: string[]
}

export interface PatchTarget {
  path: string
  hunks: PatchHunk[]
}

export class PatchError extends Error {}

/** Parses `--- a/x` / `+++ b/x` / `@@` hunks. Creating or deleting files is rejected. */
export function parseUnifiedDiff(patch: string): PatchTarget[] {
  const lines = patch.replace(/\r\n/g, '\n').split('\n')
  const targets: PatchTarget[] = []
  let index = 0

  while (index < lines.length) {
    const line = lines[index]!
    if (!line.startsWith('--- ')) {
      index += 1
      continue
    }
    const plus = lines[index + 1] ?? ''
    if (!plus.startsWith('+++ ')) throw new PatchError(`Expected a "+++" line after ${line}`)
    const path = targetPath(plus.slice(4))
    if (!path) {
      throw new PatchError('Creating or deleting files with a patch is not supported; use write_file or delete_file.')
    }
    index += 2
    const target = targets.find((entry) => entry.path === path) ?? { path, hunks: [] }
    if (!targets.includes(target)) targets.push(target)

    while (index < lines.length && lines[index]!.startsWith('@@')) {
      const header = lines[index]!
      const match = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(header)
      if (!match) throw new PatchError(`Malformed hunk header: ${header}`)
      const oldStart = Number(match[1])
      index += 1
      const body: string[] = []
      while (index < lines.length) {
        const bodyLine = lines[index]!
        if (bodyLine.startsWith('@@') || bodyLine.startsWith('--- ')) break
        if (bodyLine.startsWith('\\')) {
          index += 1
          continue
        }
        if (bodyLine === '') {
          // A final empty line is the patch's trailing newline, not a context line.
          if (index === lines.length - 1) {
            index += 1
            continue
          }
          // Some clients strip the leading space from empty context lines.
          body.push(' ')
          index += 1
          continue
        }
        if (!/^[ +\-]/.test(bodyLine)) break
        body.push(bodyLine)
        index += 1
      }
      target.hunks.push({ header, oldStart, lines: body })
    }
    if (!target.hunks.length) throw new PatchError(`No hunks found for ${path}`)
  }

  if (!targets.length) throw new PatchError('No file headers found; expected "--- a/path" and "+++ b/path".')
  return targets
}

function targetPath(header: string): string | null {
  const cleaned = header.split('\t')[0]!.trim().replace(/^[ab]\//, '')
  return cleaned === '/dev/null' ? null : cleaned
}

/** Applies hunks to a text file. All hunks must match; nothing is written on failure. */
export function applyHunks(text: string, hunks: PatchHunk[], path: string): string {
  const trailingNewline = text.endsWith('\n')
  const lines = text.split('\n')
  if (trailingNewline) lines.pop()

  let offset = 0
  for (const hunk of hunks) {
    const oldLines = hunk.lines.filter((line) => line[0] === ' ' || line[0] === '-').map((line) => line.slice(1))
    const newLines = hunk.lines.filter((line) => line[0] === ' ' || line[0] === '+').map((line) => line.slice(1))
    const expected = Math.max(0, hunk.oldStart - 1 + offset)
    let at = -1
    if (oldLines.length === 0) {
      at = Math.min(expected, lines.length)
    } else {
      const from = Math.max(0, expected - 20)
      for (let probe = from; probe <= lines.length - oldLines.length; probe++) {
        if (matchesAt(lines, oldLines, probe)) {
          at = probe
          break
        }
      }
    }
    if (at < 0) {
      throw new PatchError(
        `Hunk ${hunk.header} does not apply to ${path} (context changed); re-read the file and try again.`,
      )
    }
    lines.splice(at, oldLines.length, ...newLines)
    offset += newLines.length - oldLines.length
  }
  return lines.join('\n') + (trailingNewline ? '\n' : '')
}

function matchesAt(lines: string[], expected: string[], at: number): boolean {
  for (let i = 0; i < expected.length; i++) {
    if (lines[at + i] !== expected[i]) return false
  }
  return true
}

/** Renders a readable unified diff of the applied change (used as review output). */
export function fileDiff(path: string, before: string, after: string, context = 3): string {
  const a = before.split('\n')
  const b = after.split('\n')
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1
  let endA = a.length - 1
  let endB = b.length - 1
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1
    endB -= 1
  }
  const from = Math.max(0, start - context)
  const toA = Math.min(a.length, endA + 1 + context)
  const toB = Math.min(b.length, endB + 1 + context)
  const out = [`--- a/${path}`, `+++ b/${path}`, `@@ -${from + 1},${toA - from} +${from + 1},${toB - from} @@`]
  for (let i = from; i < start; i++) out.push(` ${a[i]}`)
  for (let i = start; i <= endA; i++) out.push(`-${a[i]}`)
  for (let i = start; i <= endB; i++) out.push(`+${b[i]}`)
  for (let i = endA + 1; i < toA; i++) out.push(` ${a[i]}`)
  return out.join('\n')
}
