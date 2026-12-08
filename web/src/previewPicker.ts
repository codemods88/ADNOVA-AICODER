export interface PreviewPick {
  selector: string
  path: string
}

/**
 * The picker is controlled by project code running inside the sandboxed
 * preview. Treat every postMessage as untrusted: parse it and let the gate
 * decide whether a capture is currently allowed.
 */
export function parsePreviewPick(data: unknown): PreviewPick | null {
  if (!data || typeof data !== 'object') return null
  const message = data as { type?: unknown; selector?: unknown; path?: unknown }
  if (message.type !== 'adnova:preview-picked') return null
  if (typeof message.selector !== 'string' || !message.selector.trim()) return null
  return {
    selector: message.selector,
    path: typeof message.path === 'string' && message.path.startsWith('/') ? message.path : '/',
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
