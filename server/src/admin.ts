import { HttpError } from './auth'
import type { Db } from './db'

export interface UserRemovalDeps {
  db: Db
  stopPreview(projectId: string): Promise<void>
  trashWorkspace(projectId: string): Promise<void>
  cancelRun(runId: string): void
}

export interface UserRemovalResult {
  projects: number
  cancelledRuns: number
}

/**
 * Removes a user, their projects and their workspace files, and cancels any
 * agent run that has not finished. Project rows cascade, so conversations,
 * runs, members and preview sessions go with them.
 */
export async function deleteUserAccount(
  deps: UserRemovalDeps,
  userId: string,
): Promise<UserRemovalResult> {
  const { db } = deps
  const projects = db.all<{ id: string }>('SELECT id FROM projects WHERE owner_id = ?', userId)
  const runs = db.all<{ id: string; finished_at: number | null }>(
    `SELECT r.id, r.finished_at FROM agent_runs r
       JOIN projects p ON p.id = r.project_id
      WHERE p.owner_id = ?`,
    userId,
  )
  let cancelledRuns = 0
  for (const run of runs) {
    if (run.finished_at) continue
    deps.cancelRun(run.id)
    cancelledRuns += 1
  }
  for (const project of projects) {
    await deps.stopPreview(project.id).catch(() => undefined)
    await deps.trashWorkspace(project.id).catch(() => undefined)
  }
  db.transaction(() => {
    for (const run of runs) db.run('DELETE FROM agent_events WHERE run_id = ?', run.id)
    db.run('DELETE FROM users WHERE id = ?', userId)
  })
  return { projects: projects.length, cancelledRuns }
}

/** Refuses to delete or demote the only remaining administrator. */
export function assertNotLastAdmin(db: Db, userId: string): void {
  const target = db.get<{ role: string }>('SELECT role FROM users WHERE id = ?', userId)
  if (target?.role !== 'admin') return
  const total = db.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0",
  )
  if (Number(total?.n ?? 0) <= 1) {
    throw new HttpError(400, 'At least one administrator must remain')
  }
}
