export interface AdminBudgetAlert {
  id: number
  email: string | null
  window_kind: 'monthly' | 'daily'
  threshold: number
  limit_usd: number
  spent_usd: number
  created_at: number
}

/** Alerts whose id has not been seen yet, newest first. */
export function freshBudgetAlerts<T extends { id: number }>(alerts: T[], seenIds: number[]): T[] {
  const seen = new Set(seenIds)
  return alerts.filter((alert) => !seen.has(alert.id))
}

/** Merges alert ids into a bounded seen list, keeping the newest entries. */
export function rememberAlertIds(
  seenIds: number[],
  alerts: Array<{ id: number }>,
  cap = 200,
): number[] {
  const merged = [...new Set([...seenIds, ...alerts.map((alert) => alert.id)])]
  return merged.slice(-cap)
}

/** Alerts created in the last 24 hours, for the admin badge. */
export function alertCountLastDay(
  alerts: Array<{ created_at: number }>,
  now = Date.now(),
): number {
  return alerts.filter((alert) => alert.created_at >= now - 86_400_000).length
}
