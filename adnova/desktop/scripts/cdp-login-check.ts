// Registers/logs in through the running desktop window and captures what the
// window shows afterwards. Used to prove the shell is functional, not just
// rendering a static page.
const CDP = process.env.ADNOVA_CDP_URL || 'http://127.0.0.1:9222'
const OUT = process.env.ADNOVA_LOGIN_PNG || '/tmp/adnova-desktop-login.png'
const EMAIL = process.env.ADNOVA_SMOKE_EMAIL || 'desktop@adnova.local'
const PASSWORD = process.env.ADNOVA_SMOKE_PASSWORD || 'desktopdemo123'

const targets = await (await fetch(`${CDP}/json`)).json()
const page = targets.find((t: any) => t.type === 'page')
if (!page) {
  console.log('no page target')
  process.exit(1)
}
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise<void>((resolve, reject) => {
  ws.onopen = () => resolve()
  ws.onerror = reject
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
async function evaluate(expression: string, awaitPromise = false) {
  const res = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true })
  return res?.result?.value
}
await send('Page.enable')
await send('Runtime.enable')

const result = await evaluate(
  `(async () => {
    const csrfRes = await fetch('/api/auth/csrf')
    const { csrfToken } = await csrfRes.json()
    const headers = { 'content-type': 'application/json', 'x-adnova-csrf': csrfToken }
    let res = await fetch('/api/auth/register', { method: 'POST', headers, body: JSON.stringify({ email: '${EMAIL}', password: '${PASSWORD}', name: 'Desktop User' }) })
    let status = res.status
    if (status === 409 || status === 400) {
      res = await fetch('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ email: '${EMAIL}', password: '${PASSWORD}' }) })
      status = res.status
    }
    const text = await res.text()
    return JSON.stringify({ status, body: text.slice(0, 160) })
  })()`,
  true,
)
console.log('auth:', result)

await evaluate('location.href = "/"')
await new Promise((r) => setTimeout(r, 4000))
console.log('after reload:', await evaluate('JSON.stringify({ url: location.pathname, heading: document.querySelector("h1")?.textContent, text: document.body.innerText.slice(0,220) })'))

const shot = await send('Page.captureScreenshot', { format: 'png' })
if (shot?.data) {
  await Bun.write(OUT, Buffer.from(shot.data, 'base64'))
  console.log('screenshot written:', OUT)
} else {
  console.log('screenshot failed')
  process.exit(1)
}
ws.close()
