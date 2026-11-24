import { redactSecrets, type SecretBox } from '@adnova/core'
import type { Db } from './db'

/**
 * Per-project secret values. Stored encrypted with the same SecretBox used for
 * provider keys, injected into commands, the terminal and the preview dev
 * server, and redacted from anything that leaves the process.
 */

const NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/
const MAX_VALUE_BYTES = 8 * 1024

export interface ProjectSecretView {
  name: string
  updatedAt: number
}

export function validateSecretName(raw: string): string {
  const name = String(raw ?? '').trim()
  if (!NAME_PATTERN.test(name)) {
    throw new Error('Secret names must look like ENV_VAR: a letter, then letters, digits or underscores (max 64).')
  }
  if (name.startsWith('ADNOVA_')) throw new Error('ADNOVA_ names are reserved for the platform.')
  return name
}

export class ProjectSecrets {
  constructor(
    private db: Db,
    private box: SecretBox,
  ) {}

  /** Names and timestamps only — values are never returned to a client. */
  list(projectId: string): ProjectSecretView[] {
    return this.db
      .all<{ name: string; updated_at: number }>(
        'SELECT name, updated_at FROM project_secrets WHERE project_id = ? ORDER BY name',
        projectId,
      )
      .map((row) => ({ name: row.name, updatedAt: row.updated_at }))
  }

  set(projectId: string, rawName: string, value: string): ProjectSecretView {
    const name = validateSecretName(rawName)
    if (!value) throw new Error('Secret value must not be empty')
    if (Buffer.byteLength(value, 'utf8') > MAX_VALUE_BYTES) {
      throw new Error('Secret values are limited to 8 KB')
    }
    const now = Date.now()
    this.db.run(
      `INSERT INTO project_secrets (project_id, name, value_enc, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project_id, name) DO UPDATE SET
         value_enc = excluded.value_enc, updated_at = excluded.updated_at`,
      projectId,
      name,
      this.box.encrypt(value),
      now,
      now,
    )
    return { name, updatedAt: now }
  }

  remove(projectId: string, rawName: string): boolean {
    return (
      this.db.run(
        'DELETE FROM project_secrets WHERE project_id = ? AND name = ?',
        projectId,
        String(rawName ?? '').trim(),
      ).changes > 0
    )
  }

  /** Decrypted values for injection. Never serialize this to a client. */
  values(projectId: string): Record<string, string> {
    const rows = this.db.all<{ name: string; value_enc: string }>(
      'SELECT name, value_enc FROM project_secrets WHERE project_id = ?',
      projectId,
    )
    const out: Record<string, string> = {}
    for (const row of rows) {
      try {
        out[row.name] = this.box.decrypt(row.value_enc)
      } catch (err) {
        console.warn(`[adnova] could not decrypt secret ${row.name}:`, err)
      }
    }
    return out
  }

  redact(projectId: string, text: string): string {
    return redactSecrets(text, Object.values(this.values(projectId)))
  }
}
