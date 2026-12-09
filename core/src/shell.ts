/** Cross-platform shell resolution shared by the server, CLI and desktop. */

import { existsSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'

let cachedBash: string | null | undefined

/**
 * Locates a POSIX-compatible bash. Windows often has no `bash` on PATH even
 * when Git for Windows is installed, so the usual install locations are
 * checked as well. The result is cached for the lifetime of the process.
 */
export function findBash(): string | null {
  if (cachedBash !== undefined) return cachedBash
  const candidates: string[] = []
  for (const key of ['ADNOVA_BASH', 'BASH'] as const) {
    const value = process.env[key]
    if (value) candidates.push(value)
  }
  if (typeof Bun !== 'undefined' && typeof Bun.which === 'function') {
    const which = Bun.which('bash')
    if (which) candidates.push(which)
  }
  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files'
    const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
    const localAppData = process.env.LOCALAPPDATA ?? ''
    candidates.push(
      join(programFiles, 'Git', 'bin', 'bash.exe'),
      join(programFiles, 'Git', 'usr', 'bin', 'bash.exe'),
      join(programFilesX86, 'Git', 'bin', 'bash.exe'),
      ...(localAppData ? [join(localAppData, 'Programs', 'Git', 'bin', 'bash.exe')] : []),
    )
  }
  const found = candidates.find((candidate) => {
    try {
      return existsSync(candidate)
    } catch {
      return false
    }
  })
  cachedBash = found ?? null
  return cachedBash
}

let cachedGit: string | null | undefined

/** Locates a git executable, including Git for Windows when it is not on PATH. */
export function findGit(): string | null {
  if (cachedGit !== undefined) return cachedGit
  const candidates: string[] = []
  if (process.env.ADNOVA_GIT) candidates.push(process.env.ADNOVA_GIT)
  if (typeof Bun !== 'undefined' && typeof Bun.which === 'function') {
    const which = Bun.which('git')
    if (which) candidates.push(which)
  }
  if (process.platform === 'win32') {
    const bash = findBash()
    if (bash) {
      const gitRoot = dirname(dirname(bash))
      candidates.push(join(dirname(bash), 'git.exe'))
      candidates.push(join(gitRoot, 'bin', 'git.exe'), join(gitRoot, 'cmd', 'git.exe'))
    }
  }
  const found = candidates.find((candidate) => {
    try {
      return existsSync(candidate)
    } catch {
      return false
    }
  })
  cachedGit = found ?? null
  return cachedGit
}

/** Directories that must be on PATH for the resolved bash to find git and coreutils. */
export function shellPathDirs(bash: string): string[] {
  const bin = dirname(bash)
  const dirs = [bin]
  if (process.platform === 'win32') {
    const gitRoot = dirname(bin)
    dirs.push(join(gitRoot, 'usr', 'bin'), join(gitRoot, 'cmd'))
  }
  return dirs
}

/**
 * Returns a copy of `env` whose PATH includes the shell's own bin directories,
 * so `git`, `sed`, `grep` and friends resolve when bash comes from Git for
 * Windows and is not on the inherited PATH.
 */
export function augmentPath(
  env: Record<string, string | undefined>,
  bash: string | null = findBash(),
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) out[key] = value
  }
  const current = out.PATH ?? out.Path ?? ''
  const existing = current.split(delimiter).filter(Boolean)
  // The running runtime (bun/node) is often installed somewhere that is not on
  // the inherited PATH; make sure child commands can still find it.
  const extra: string[] = []
  if (typeof process !== 'undefined' && process.execPath) extra.push(dirname(process.execPath))
  if (bash) extra.push(...shellPathDirs(bash))
  const dirs = extra.filter((dir) => !existing.includes(dir))
  if (!dirs.length) return out
  out.PATH = [...dirs, ...existing].join(delimiter)
  if (process.platform === 'win32') out.Path = out.PATH
  return out
}

/**
 * Builds the argv used to run a shell command. Prefers bash when it can be
 * found, and falls back to cmd.exe on Windows or /bin/sh elsewhere.
 */
export function shellArgs(command: string): string[] {
  const bash = findBash()
  if (bash) return [bash, '-lc', command]
  if (process.platform === 'win32') {
    return [process.env.ComSpec ?? 'cmd.exe', '/d', '/s', '/c', command]
  }
  return ['/bin/sh', '-lc', command]
}
