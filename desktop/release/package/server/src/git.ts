import type { WorkspaceManager } from './workspace'

export interface GitStatus {
  branch: string
  changes: Array<{ status: string; path: string }>
  ahead: number
  behind: number
  clean: boolean
  isRepo: boolean
}

export class GitService {
  constructor(private workspaces: WorkspaceManager) {}

  private async git(projectId: string, args: string): Promise<{ ok: boolean; output: string }> {
    const result = await this.workspaces.runCommand(projectId, `git ${args}`, {
      timeoutMs: 20_000,
    })
    return {
      ok: result.exitCode === 0,
      output: [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n'),
    }
  }

  async isRepo(projectId: string): Promise<boolean> {
    const result = await this.git(projectId, 'rev-parse --is-inside-work-tree')
    return result.ok && result.output.includes('true')
  }

  async init(projectId: string): Promise<void> {
    if (await this.isRepo(projectId)) return
    await this.git(projectId, 'init -b main')
    await this.workspaces.runCommand(
      projectId,
      'printf "node_modules\\n.env\\n.adnova\\ndist\\n" > .gitignore',
      { timeoutMs: 5000 },
    )
  }

  async status(projectId: string): Promise<GitStatus> {
    if (!(await this.isRepo(projectId))) {
      return { branch: '', changes: [], ahead: 0, behind: 0, clean: true, isRepo: false }
    }
    const branchResult = await this.git(projectId, 'rev-parse --abbrev-ref HEAD')
    const statusResult = await this.git(projectId, 'status --porcelain=v1 -uall')
    const changes = statusResult.output
      .split('\n')
      .filter(Boolean)
      .map((line) => ({ status: line.slice(0, 2).trim(), path: line.slice(3) }))
    let ahead = 0
    let behind = 0
    const counts = await this.git(projectId, 'rev-list --left-right --count @{u}...HEAD')
    const match = counts.output.match(/^(\d+)\s+(\d+)/)
    if (match) {
      behind = Number(match[1])
      ahead = Number(match[2])
    }
    return {
      // A repository with no commits has no HEAD yet; git prints a fatal error
      // instead of a branch name.
      branch: branchResult.ok && branchResult.output ? branchResult.output : 'main',
      changes,
      ahead,
      behind,
      clean: changes.length === 0,
      isRepo: true,
    }
  }

  async diff(projectId: string, path?: string, staged = false): Promise<string> {
    const args = ['diff', staged ? '--cached' : '', path ? `-- ${shellSafe(path)}` : '']
      .filter(Boolean)
      .join(' ')
    const result = await this.git(projectId, args)
    return result.output
  }

  async log(projectId: string, limit = 25): Promise<Array<{ hash: string; subject: string; date: string; author: string }>> {
    const result = await this.git(
      projectId,
      `log -n ${Math.min(100, Math.max(1, limit))} --pretty=format:%h%x1f%s%x1f%ad%x1f%an --date=short`,
    )
    if (!result.ok) return []
    return result.output
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [hash, subject, date, author] = line.split('\x1f')
        return { hash: hash ?? '', subject: subject ?? '', date: date ?? '', author: author ?? '' }
      })
  }

  async commit(projectId: string, message: string, authorName = 'AD NOVA Agent', authorEmail = 'agent@adnova.local'): Promise<{ ok: boolean; output: string }> {
    const safeMessage = message.replace(/["`$\\]/g, '').slice(0, 300) || 'Update from AD NOVA'
    await this.git(projectId, 'add -A')
    const result = await this.workspaces.runCommand(
      projectId,
      `git -c user.name=${shellSafe(authorName)} -c user.email=${shellSafe(authorEmail)} commit -m ${shellSafe(safeMessage)}`,
      { timeoutMs: 30_000 },
    )
    return {
      ok: result.exitCode === 0,
      output: [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n'),
    }
  }

  async branches(projectId: string): Promise<string[]> {
    const result = await this.git(projectId, 'branch --format=%(refname:short)')
    return result.output.split('\n').filter(Boolean)
  }

  async checkout(projectId: string, branch: string): Promise<{ ok: boolean; output: string }> {
    if (!/^[A-Za-z0-9._\/-]{1,120}$/.test(branch)) {
      return { ok: false, output: 'Invalid branch name' }
    }
    const exists = (await this.branches(projectId)).includes(branch)
    return this.git(projectId, exists ? `checkout ${shellSafe(branch)}` : `checkout -b ${shellSafe(branch)}`)
  }

  async revertFile(projectId: string, path: string): Promise<{ ok: boolean; output: string }> {
    return this.git(projectId, `checkout -- ${shellSafe(path)}`)
  }
}

function shellSafe(value: string): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}
