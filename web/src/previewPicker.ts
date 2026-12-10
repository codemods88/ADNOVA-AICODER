export interface PreviewPick {
  selector: string
  path: string
  /** Element details computed inside the preview frame (untrusted, bounded). */
  tag?: string
  text?: string
  rect?: { x: number; y: number; width: number; height: number }
  styles?: Record<string, string>
}

function finiteRect(value: unknown): PreviewPick['rect'] {
  if (!value || typeof value !== 'object') return undefined
  const rect = value as { x?: unknown; y?: unknown; width?: unknown; height?: unknown }
  const nums = [rect.x, rect.y, rect.width, rect.height].map((n) => Number(n))
  if (nums.some((n) => !Number.isFinite(n))) return undefined
  return { x: nums[0]!, y: nums[1]!, width: nums[2]!, height: nums[3]! }
}

/**
 * The picker is controlled by project code running inside the sandboxed
 * preview. Treat every postMessage as untrusted: parse it and let the gate
 * decide whether a capture is currently allowed.
 */
export function parsePreviewPick(data: unknown): PreviewPick | null {
  if (!data || typeof data !== 'object') return null
  const message = data as {
    type?: unknown
    selector?: unknown
    path?: unknown
    tag?: unknown
    text?: unknown
    rect?: unknown
    styles?: unknown
  }
  if (message.type !== 'adnova:preview-picked') return null
  if (typeof message.selector !== 'string' || !message.selector.trim()) return null
  const styles =
    message.styles && typeof message.styles === 'object' && !Array.isArray(message.styles)
      ? Object.fromEntries(
          Object.entries(message.styles as Record<string, unknown>)
            .filter(([, value]) => typeof value === 'string')
            .slice(0, 20)
            .map(([key, value]) => [key.slice(0, 40), value as string]),
        )
      : undefined
  return {
    selector: message.selector.slice(0, 500),
    path: typeof message.path === 'string' && message.path.startsWith('/') ? message.path : '/',
    tag: typeof message.tag === 'string' ? message.tag.slice(0, 40) : undefined,
    text: typeof message.text === 'string' ? message.text.replace(/\s+/g, ' ').trim().slice(0, 300) : undefined,
    rect: finiteRect(message.rect),
    styles,
  }
}

export function isPreviewPickCancelled(data: unknown): boolean {
  return Boolean(
    data &&
      typeof data === 'object' &&
      (data as { type?: unknown }).type === 'adnova:preview-pick-cancelled',
  )
}

/**
 * One pick activation permits one capture. `take()` is synchronous so a
 * burst of messages from the preview cannot start concurrent captures.
 */
export class PreviewPickGate {
  private active = false
  private consumed = false
  private busy = false

  activate(): void {
    this.active = true
    this.consumed = false
  }

  deactivate(): void {
    this.active = false
  }

  take(): boolean {
    if (!this.active || this.consumed || this.busy) return false
    this.active = false
    this.consumed = true
    this.busy = true
    return true
  }

  finish(): void {
    this.busy = false
  }

  get isActive(): boolean {
    return this.active
  }
}
