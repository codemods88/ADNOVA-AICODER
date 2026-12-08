import { describe, expect, test } from 'bun:test'
import {
  alertCountLastDay,
  freshBudgetAlerts,
  rememberAlertIds,
  type AdminBudgetAlert,
} from '../web/src/budgetAlerts'

const NOW = Date.UTC(2026, 4, 15, 12)

function alert(id: number, createdAt = NOW): AdminBudgetAlert {
  return {
    id,
    email: 'u@example.com',
    window_kind: 'monthly',
    threshold: 80,
    limit_usd: 10,
    spent_usd: 8,
    created_at: createdAt,
  }
}

describe('admin budget alert polling', () => {
  test('only fresh alerts are returned, deduped by id', () => {
    const alerts = [alert(3), alert(2), alert(1)]
    expect(freshBudgetAlerts(alerts, [1, 2]).map((item) => item.id)).toEqual([3])
    expect(freshBudgetAlerts(alerts, [1, 2, 3])).toEqual([])
    expect(freshBudgetAlerts(alerts, []).map((item) => item.id)).toEqual([3, 2, 1])
  })

  test('remembering ids keeps each once and caps the list', () => {
    expect(rememberAlertIds([1, 2], [alert(2), alert(3)], 10)).toEqual([1, 2, 3])
    const capped = rememberAlertIds([1, 2, 3], [alert(4), alert(5)], 3)
    expect(capped).toEqual([3, 4, 5])
    // After remembering, the same alerts are no longer fresh.
    expect(freshBudgetAlerts([alert(2), alert(3)], rememberAlertIds([1, 2], [alert(2), alert(3)]))).toEqual([])
  })

  test('the badge only counts the last 24 hours', () => {
    const alerts = [alert(1), alert(2, NOW - 2 * 86_400_000), alert(3, NOW - 1000)]
    expect(alertCountLastDay(alerts, NOW)).toBe(2)
  })
})
