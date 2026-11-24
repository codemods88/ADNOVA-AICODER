import type { Db } from './db'

export const MAX_ARTIFACT_CONTENT = 200_000

export interface ArtifactInput {
  title?: string
  kind?: string
  content?: string
}

export type ArtifactValidation =
  | { ok: true; title: string; kind: 'doc' | 'table'; content: string }
  | { ok: false; status: number; error: string }

/** Shared by the HTTP route and the agent's create_artifact sink. */
export function validateArtifact(input: ArtifactInput): ArtifactValidation {
  const title = String(input.title ?? '').trim().slice(0, 120)
  const content = String(input.content ?? '')
  if (!title) return { ok: false, status: 400, error: 'title is required' }
  if (!content.trim()) return { ok: false, status: 400, error: 'content is required' }
  if (content.length > MAX_ARTIFACT_CONTENT) {
    return { ok: false, status: 413, error: 'Artifact content is limited to 200 KB' }
  }
  return { ok: true, title, kind: input.kind === 'table' ? 'table' : 'doc', content }
}

export interface NewArtifact {
  id: string
  title: string
  kind: 'doc' | 'table'
  content: string
  created_at: number
  updated_at: number
}

export function insertArtifact(
  db: Db,
  input: { projectId: string; userId?: string | null; title: string; kind: 'doc' | 'table'; content: string },
): NewArtifact {
  const id = `art_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
  const now = Date.now()
  db.run(
    `INSERT INTO artifacts (id, project_id, user_id, title, kind, content, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    input.projectId,
    input.userId ?? null,
    input.title,
    input.kind,
    input.content,
    now,
    now,
  )
  return {
    id,
    title: input.title,
    kind: input.kind,
    content: input.content,
    created_at: now,
    updated_at: now,
  }
}
