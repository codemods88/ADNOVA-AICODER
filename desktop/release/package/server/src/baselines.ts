import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { comparePngs } from './visual'

export interface VisualComparison {
  status: 'new' | 'updated' | 'same' | 'changed'
  changedPercent: number
  baselineAt?: number
}

/** Only these characters reach a file name, so a route can never escape its folder. */
function routeKey(route: string): string {
  const clean = route.split('?')[0] ?? '/'
  return clean.replace(/^\/+|\/+$/g, '').replace(/[^a-zA-Z0-9._-]+/g, '_') || 'root'
}

/**
 * One screenshot per project route, stored next to the data dir. The first
 * capture of a route becomes its baseline; later captures report how much of
 * the sampled page changed, and `update` replaces the baseline on purpose.
 */
export class PreviewBaselines {
  constructor(private root: string) {}

  private paths(projectId: string, route: string): { png: string; meta: string } {
    const base = join(this.root, projectId, routeKey(route))
    return { png: `${base}.png`, meta: `${base}.json` }
  }

  async compare(
    projectId: string,
    route: string,
    png: Buffer,
    update = false,
  ): Promise<VisualComparison> {
    const paths = this.paths(projectId, route)
    const existing = await readFile(paths.png).catch(() => null)

    if (!existing || update) {
      await mkdir(dirname(paths.png), { recursive: true, mode: 0o700 })
      await writeFile(paths.png, png)
      const baselineAt = Date.now()
      await writeFile(
        paths.meta,
        JSON.stringify({ route, capturedAt: baselineAt, bytes: png.byteLength }),
      )
      return { status: existing ? 'updated' : 'new', changedPercent: 0, baselineAt }
    }

    const meta = await readFile(paths.meta, 'utf8')
      .then((raw) => JSON.parse(raw) as { capturedAt?: number })
      .catch(() => ({}) as { capturedAt?: number })
    if (existing.equals(png)) {
      return { status: 'same', changedPercent: 0, baselineAt: meta.capturedAt }
    }
    const { changedPercent } = comparePngs(existing, png)
    return {
      status: changedPercent >= 1 ? 'changed' : 'same',
      changedPercent,
      baselineAt: meta.capturedAt,
    }
  }

  /** Removes a route's baseline so the next capture becomes the new one. */
  async clear(projectId: string, route: string): Promise<void> {
    const paths = this.paths(projectId, route)
    await rm(paths.png, { force: true })
    await rm(paths.meta, { force: true })
  }
}
