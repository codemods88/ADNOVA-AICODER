import { describe, expect, test } from 'bun:test'
import { lastSentPrompt } from '../web/src/retryPrompt'

describe('Retry prompt selection', () => {
  test('uses the last submitted prompt instead of a newer picker entry', () => {
    const messages = [
      { role: 'user', text: 'Fix the failing build' },
      { role: 'assistant', text: 'Working on it.' },
      {
        role: 'user',
        text: 'Preview element `main > h1` (h1, 320×40)',
        source: 'picker' as const,
      },
    ]

    expect(lastSentPrompt(messages)).toBe('Fix the failing build')
  })

  test('returns the newest submitted prompt when picker entries are interleaved', () => {
    const messages = [
      { role: 'user', text: 'First request' },
      { role: 'user', text: 'Preview element `button`', source: 'picker' as const },
      { role: 'user', text: 'Second request' },
      { role: 'user', text: 'Preview element `input`', source: 'picker' as const },
    ]

    expect(lastSentPrompt(messages)).toBe('Second request')
  })

  test('has no prompt to retry when the chat only contains picker entries', () => {
    expect(
      lastSentPrompt([
        { role: 'user', text: 'Preview element `main > h1`', source: 'picker' as const },
        { role: 'assistant', text: 'Captured.' },
      ]),
    ).toBeNull()
  })

  test('treats untagged user messages as submitted prompts', () => {
    expect(lastSentPrompt([{ role: 'user', text: 'Loaded from conversation history' }])).toBe(
      'Loaded from conversation history',
    )
  })
})
