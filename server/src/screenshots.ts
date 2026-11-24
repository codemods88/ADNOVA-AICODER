import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export interface ScreenshotInfo {
  name: string
  bytes: number
  capturedAt: number
}

const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*\.png$/i

/**
 * Agent preview captures live under the data directory, one folder per
 * project. Names are validated on the way in and out so a request can only
 * ever read the project's own images.
 */
export class ScreenshotStore {
  constructor(private root: string) {}

  private dirFor(projectId: string): string {
    return join(this.root, projectId)
  }

  async save(projectId: string, png: Uint8Array): Promise<ScreenshotInfo> {
    const dir = this.dirFor(projectId)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const name = `preview-${new Date().toISOString().replace(/[:.]/g, '-')}.png`
    await writeFile(join(dir, name), png)
    return { name, bytes: png.byteLength, capturedAt: Date.now() }
  }

  /** Newest first. Missing folders are simply empty. */
  async list(projectId: string, limit = 20): Promise<ScreenshotInfo[]> {
    const dir = this.dirFor(projectId)
    let entries: string[]
    try {
      entries = await readdir(dir)
    } catch {
      return []
    }
    const out: ScreenshotInfo[] = []
    for (const name of entries) {
      if (!NAME_PATTERN.test(name)) continue
      const info = await stat(join(dir, name)).catch(() => null)
      if (!info?.isFile()) continue
      out.push({ name, bytes: info.size, capturedAt: info.mtimeMs })
    }
    return out.sort((a, b) => b.capturedAt - a.capturedAt).slice(0, limit)
  }

  async latest(projectId: string): Promise<ScreenshotInfo | null> {
    return (await this.list(projectId, 1))[0] ?? null
  }

  /** Returns null for unknown names and anything that is not a plain PNG name. */
  async read(projectId: string, name: string): Promise<Buffer | null> {
    if (!NAME_PATTERN.test(name)) return null
    try {
      return await readFile(join(this.dirFor(projectId), name))
    } catch {
      return null
    }
  }
}
