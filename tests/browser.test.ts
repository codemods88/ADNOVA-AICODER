import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { capturePage, findBrowser, type BrowserHandle } from '../server/src/browser'

/**
 * Exercises the preview capture against a scripted DevTools endpoint: the same
 * HTTP + WebSocket shape Chrome exposes, so the client is tested without
 * installing a browser.
 */

let fake: ReturnType<typeof Bun.serve> | null = null
const methods: string[] = []
let closes = 0

beforeAll(() => {
  fake = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req, srv) {
      const url = new URL(req.url)
      if (url.pathname === '/json/list') {
        return Response.json([
          { type: 'page', webSocketDebuggerUrl: `ws://127.0.0.1:${fake!.port}/devtools/page/page-1` },
        ])
      }
      if (url.pathname === '/devtools/page/page-1' && srv.upgrade(req, { data: {} })) return
      return new Response('not found', { status: 404 })
    },
    websocket: {
      message(ws, raw) {
        const message = JSON.parse(String(raw)) as { id?: number; method?: string }
        methods.push(String(message.method))
        const reply = (result: unknown) => ws.send(JSON.stringify({ id: message.id, result }))
        const emit = (method: string, params: unknown) => ws.send(JSON.stringify({ method, params }))
        switch (message.method) {
          case 'Page.navigate':
            reply({ frameId: 'frame-1' })
            setTimeout(() => {
              emit('Runtime.consoleAPICalled', {
                type: 'error',
                args: [{ type: 'string', value: 'Failed to load resource: 404' }],
              })
              emit('Runtime.exceptionThrown', {
                exceptionDetails: {
                  text: 'Uncaught',
                  exception: { description: 'ReferenceError: plans is not defined' },
                },
              })
              emit('Log.entryAdded', {
                entry: { level: 'warning', text: 'Deprecated API used', url: 'http://127.0.0.1:9/app.js' },
              })
              emit('Network.requestWillBeSent', {
                requestId: 'req-1',
                request: { url: 'http://127.0.0.1:9/missing.png' },
              })
              emit('Network.responseReceived', {
                requestId: 'req-2',
                response: { url: 'http://127.0.0.1:9/api/plans', status: 500 },
              })
              emit('Network.loadingFailed', {
                requestId: 'req-1',
                errorText: 'net::ERR_CONNECTION_REFUSED',
              })
              emit('Page.loadEventFired', { timestamp: 1 })
            }, 20)
            return
          case 'Runtime.evaluate':
            reply({
              result: {
                type: 'string',
                value: JSON.stringify({
                  title: 'Plans',
                  url: 'http://127.0.0.1:9/pricing',
                  viewport: { width: 1280, height: 800 },
                  document: { width: 1420, height: 2100 },
                  overflow: ['div.plans spans x=0..1420 of 1280px'],
                  brokenImages: ['/missing.png'],
                  text: 'Plans from £5',
                }),
              },
            })
            return
          case 'Page.captureScreenshot':
            reply({ data: Buffer.from('fake-png-bytes').toString('base64') })
            return
          default:
            reply({})
        }
      },
    },
  })
})

afterAll(() => {
  fake?.stop(true)
})

describe('preview capture', () => {
  test('returns a screenshot, console errors, failed requests and layout notes', async () => {
    const handle: BrowserHandle = {
      devtoolsUrl: `ws://127.0.0.1:${fake!.port}/devtools/browser/fake`,
      close: async () => {
        closes += 1
      },
    }
    const capture = await capturePage('http://127.0.0.1:9/pricing', {
      launch: async () => handle,
      settleMs: 50,
      timeoutMs: 5000,
      fullPage: true,
    })

    expect(capture.png.toString()).toBe('fake-png-bytes')
    expect(capture.metrics).toMatchObject({
      title: 'Plans',
      viewport: { width: 1280, height: 800 },
      document: { width: 1420, height: 2100 },
      overflow: ['div.plans spans x=0..1420 of 1280px'],
      brokenImages: ['/missing.png'],
      text: 'Plans from £5',
    })
    expect(capture.console).toContainEqual({ level: 'error', text: 'Failed to load resource: 404' })
    expect(
      capture.console.some((entry) => entry.level === 'error' && entry.text.includes('plans is not defined')),
    ).toBe(true)
    expect(
      capture.console.some((entry) => entry.level === 'warning' && entry.text.includes('Deprecated API used')),
    ).toBe(true)
    expect(capture.failedRequests).toContainEqual({
      url: 'http://127.0.0.1:9/api/plans',
      status: 500,
    })
    expect(capture.failedRequests).toContainEqual({
      url: 'http://127.0.0.1:9/missing.png',
      error: 'net::ERR_CONNECTION_REFUSED',
    })
    expect(methods).toContain('Page.navigate')
    expect(methods).toContain('Page.captureScreenshot')
    // The browser is closed even though the capture succeeded.
    expect(closes).toBe(1)
  })

  test('returns empty capture when no browser is installed', async () => {
    const original = process.env.ADNOVA_CHROME_PATH
    process.env.ADNOVA_CHROME_PATH = '/nonexistent/chrome-binary'
    try {
      expect(findBrowser()).toBeNull()
      const result = await capturePage('http://127.0.0.1:9/')
      expect(result.png.length).toBe(0)
      expect(result.console.length).toBe(0)
      expect(result.failedRequests.length).toBe(0)
      expect(result.interactions.length).toBe(0)
    } finally {
      if (original === undefined) delete process.env.ADNOVA_CHROME_PATH
      else process.env.ADNOVA_CHROME_PATH = original
    }
  })
})
