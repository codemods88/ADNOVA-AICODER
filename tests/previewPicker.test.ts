import { describe, expect, test } from 'bun:test'
import {
  isPreviewPickCancelled,
  parsePreviewPick,
  PreviewPickGate,
} from '../web/src/previewPicker'

describe('preview picker message gate', () => {
  test('ignores a pick while the picker is inactive', () => {
    const gate = new PreviewPickGate()
    expect(gate.take()).toBe(false)
  })

  test('allows exactly one capture for one pick activation', () => {
    const gate = new PreviewPickGate()
    gate.activate()
    expect(gate.take()).toBe(true)
    expect(gate.take()).toBe(false)
    gate.finish()
    expect(gate.take()).toBe(false)

    // A new activation is required before another pick can be consumed.
    gate.activate()
    expect(gate.take()).toBe(true)
  })

  test('rejects a repeated message after a cancelled activation', () => {
    const gate = new PreviewPickGate()
    gate.activate()
    gate.deactivate()
    expect(gate.take()).toBe(false)
  })

  test('parses only well-formed pick messages and keeps paths under the preview', () => {
    expect(
      parsePreviewPick({
        type: 'adnova:preview-picked',
        selector: 'main > h1',
        path: '/docs?tab=1',
      }),
    ).toEqual({ selector: 'main > h1', path: '/docs?tab=1' })

    expect(
      parsePreviewPick({ type: 'adnova:preview-picked', selector: 'h1', path: 'https://example.com' }),
    ).toEqual({ selector: 'h1', path: '/' })

    expect(parsePreviewPick({ type: 'adnova:preview-picked', selector: '  ' })).toBeNull()
    expect(parsePreviewPick({ type: 'adnova:preview-picked' })).toBeNull()
    expect(parsePreviewPick({ type: 'other', selector: 'h1' })).toBeNull()
    expect(parsePreviewPick(null)).toBeNull()
  })

  test('carries bounded element details from the preview frame', () => {
    const pick = parsePreviewPick({
      type: 'adnova:preview-picked',
      selector: '#calc',
      path: '/',
      tag: 'DIV',
      text: '  hello world  ',
      rect: { x: 10, y: 20, width: 100.5, height: 40 },
      styles: { color: 'red', display: 'flex', evil: 42 },
    })
    expect(pick).toMatchObject({
      selector: '#calc',
      path: '/',
      tag: 'DIV',
      text: 'hello world',
      rect: { x: 10, y: 20, width: 100.5, height: 40 },
      styles: { color: 'red', display: 'flex' },
    })

    // Malformed details are dropped, not trusted.
    const stripped = parsePreviewPick({
      type: 'adnova:preview-picked',
      selector: '#calc',
      path: '/',
      rect: { x: 'x', width: 1 },
      styles: ['not', 'an', 'object'],
      tag: 9,
    })
    expect(stripped).toEqual({ selector: '#calc', path: '/' })
  })

  test('recognises the cancellation message', () => {
    expect(isPreviewPickCancelled({ type: 'adnova:preview-pick-cancelled' })).toBe(true)
    expect(isPreviewPickCancelled({ type: 'adnova:preview-picked' })).toBe(false)
    expect(isPreviewPickCancelled(null)).toBe(false)
  })
})
