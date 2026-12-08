// Captures a screenshot and page metadata from the running Electron window
// through the Chrome DevTools Protocol.
const CDP = process.env.ADNOVA_CDP_URL || 'http://127.0.0.1:9222'
const OUT = process.env.ADNOVA_SMOKE_PNG || '/tmp/adnova-desktop-smoke.png'

const targets = await (await fetch(`${CDP}/json`)).json()
const page = targets.find((t: any) => t.type === 'page')
if (!page) {
  console.log('no page target', JSON.stringify(targets).slice(0, 400))
  process.exit(1)
}
console.log('page url:', page.url)
console.log('page title:', page.title)

const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise<void>((resolve, reject) => {
  ws.onopen = () => resolve()
  ws.onerror = (e) => reject(e)
})

let nextId = 0
function send(method: string, params: Record<string, unknown> = {}): Promise<any> {
  const id = ++nextId
  return new Promise((resolve) => {
    const handler = (event: MessageEvent) => {
      const msg = JSON.parse(String(event.data))
      if (msg.id === id) {
        ws.removeEventListener('message', handler as any)
        resolve(msg.result ?? msg.error)
      }
    }
    ws.addEventListener('message', handler as any)
    ws.send(JSON.stringify({ id, method, params }))
  })
}

await send('Page.enable')
await send('Runtime.enable')
const body = await send('Runtime.evaluate', {
  expression: `JSON.stringify({ title: document.title, heading: document.querySelector('h1, h2')?.textContent?.slice(0,120), bodyText: document.body.innerText.slice(0, 200), hasRoot: !!document.getElementById('root') })`,
  returnByValue: true,
})
console.log('dom:', body?.result?.value)

const shot = await send('Page.captureScreenshot', { format: 'png' })
if (shot?.data) {
  await Bun.write(OUT, Buffer.from(shot.data, 'base64'))
  console.log('screenshot written:', OUT)
} else {
  console.log('screenshot failed:', JSON.stringify(shot).slice(0, 200))
  process.exit(1)
}
ws.close()
