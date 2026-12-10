import { deflateRawSync } from 'node:zlib'
import { mkdtemp, readFile, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { extractZipToDirectory, detectTemplateFromFiles, looksLikeZip } from '../server/src/zip'

/**
 * Project import: the ZIP extractor is exercised directly for archive-level
 * behaviour (paths, junk, traversal) and once through the HTTP API to prove
 * the whole upload -> workspace -> project flow.
 */

const PORT = 5300 + Math.floor(Math.random() * 200)
const BASE = `http://127.0.0.1:${PORT}`
let dataDir = ''
let serverProc: ReturnType<typeof Bun.spawn> | null = null
let serverLog = ''

// ---------------------------------------------------------------------------
// Minimal ZIP builder (no CRC verification needed: the extractor does not rely
// on it, inflate errors surface corruption anyway).
// ---------------------------------------------------------------------------

function u16(value: number): Uint8Array {
  const bytes = new Uint8Array(2)
  new DataView(bytes.buffer).setUint16(0, value, true)
  return bytes
}

function u32(value: number): Uint8Array {
  const bytes = new Uint8Array(4)
  new DataView(bytes.buffer).setUint32(0, value, true)
  return bytes
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

interface ZipEntry {
  name: string
  data?: Uint8Array
  method?: 0 | 8
  /** Unix mode placed in the external-attributes host word (0 = none). */
  mode?: number
}

function buildZip(entries: ZipEntry[]): Uint8Array {
  const encoder = new TextEncoder()
  const localChunks: Uint8Array[] = []
  const centralChunks: Uint8Array[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const raw = entry.data ?? new Uint8Array(0)
    const method = entry.method ?? (entry.name.endsWith('/') ? 0 : 8)
    const payload = method === 8 ? deflateRawSync(raw) : raw
    const localOffset = offset

    const local = concat([
      u32(0x04034b50), u16(20), u16(0), u16(method), u16(0), u16(0),
      u32(0), u32(payload.length), u32(raw.length),
      u16(nameBytes.length), u16(0), nameBytes,
      payload,
    ])
    localChunks.push(local)
    offset += local.length

    centralChunks.push(concat([
      u32(0x02014b50), u16(20), u16(20), u16(0), u16(method), u16(0), u16(0),
      u32(0), u32(payload.length), u32(raw.length),
      u16(nameBytes.length), u16(0), u16(0), u16(0), u16(0),
      u32(entry.mode ? entry.mode << 16 : 0), u32(localOffset), nameBytes,
    ]))
  }

  const cd = concat(centralChunks)
  const cdOffset = offset
  const eocd = concat([
    u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length),
    u32(cd.length), u32(cdOffset), u16(0),
  ])
  return concat([...localChunks, cd, eocd])
}

function zipOf(files: Record<string, string | Uint8Array>): Uint8Array {
  const encoder = new TextEncoder()
  return buildZip(
    Object.entries(files).map(([name, data]) => ({
      name,
      data: typeof data === 'string' ? encoder.encode(data) : data,
    })),
  )
}

// ---------------------------------------------------------------------------
// Unit tests for the extractor
// ---------------------------------------------------------------------------

describe('zip extractor', () => {
  let root = ''
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'adnova-zip-'))
  })
  afterAll(async () => {
    await rm(root, { recursive: true, force: true }).catch(() => undefined)
  })

  test('extracts stored and deflate entries with nested folders', async () => {
    const dest = join(root, 'basic')
    const archive = zipOf({
      'index.html': '<h1>hello</h1>',
      'src/app.ts': 'export const app = 1',
      'src/deep/util.ts': 'export const util = 2',
      'assets/logo.bin': new Uint8Array([0, 1, 2, 250, 251]),
    })
    expect(looksLikeZip(archive)).toBe(true)
    const result = await extractZipToDirectory(archive, dest)
    expect(result.files.sort()).toEqual(['assets/logo.bin', 'index.html', 'src/app.ts', 'src/deep/util.ts'])
    expect(await readFile(join(dest, 'index.html'), 'utf8')).toBe('<h1>hello</h1>')
    expect(await readFile(join(dest, 'src', 'app.ts'), 'utf8')).toBe('export const app = 1')
    expect(await readFile(join(dest, 'src', 'deep', 'util.ts'), 'utf8')).toBe('export const util = 2')
    expect([...(await readFile(join(dest, 'assets', 'logo.bin')))]).toEqual([0, 1, 2, 250, 251])
  })

  test('strips a single shared top-level folder', async () => {
    const dest = join(root, 'rooted')
    const archive = zipOf({
      'my-project/': '',
      'my-project/index.html': '<p>rooted</p>',
      'my-project/src/main.ts': 'export {}',
    })
    const result = await extractZipToDirectory(archive, dest)
    expect(result.strippedRoot).toBe('my-project')
    expect(result.files.sort()).toEqual(['index.html', 'src/main.ts'])
    expect(await readFile(join(dest, 'index.html'), 'utf8')).toBe('<p>rooted</p>')
  })

  test('keeps files when several top-level folders exist', async () => {
    const dest = join(root, 'multi')
    const archive = zipOf({ 'docs/readme.md': '# docs', 'index.html': '<p>multi</p>' })
    const result = await extractZipToDirectory(archive, dest)
    expect(result.strippedRoot).toBeUndefined()
    expect(await readFile(join(dest, 'docs', 'readme.md'), 'utf8')).toBe('# docs')
  })

  test('skips node_modules, system junk and keeps the rest', async () => {
    const dest = join(root, 'junk')
    const archive = zipOf({
      'package.json': '{"name":"x"}',
      'node_modules/left-pad/index.js': 'module.exports = 1',
      'node_modules/left-pad/package.json': '{}',
      '.DS_Store': 'junk',
      '__MACOSX/meta': 'junk',
      'src/index.ts': 'export {}',
    })
    const result = await extractZipToDirectory(archive, dest)
    expect(result.files.sort()).toEqual(['package.json', 'src/index.ts'])
    expect(result.skipped.length).toBeGreaterThanOrEqual(3)
    await expect(readFile(join(dest, 'node_modules', 'left-pad', 'index.js'))).rejects.toThrow()
  })

  test('rejects traversal and absolute paths but imports the safe entries', async () => {
    const dest = join(root, 'safety')
    const archive = zipOf({
      '../escape.txt': 'nope',
      '/etc/passwd': 'nope',
      'safe.txt': 'yes',
    })
    const result = await extractZipToDirectory(archive, dest)
    expect(result.files).toEqual(['safe.txt'])
    expect(await readFile(join(dest, 'safe.txt'), 'utf8')).toBe('yes')
    // Nothing was written outside the destination.
    const parentEntries = await readdir(root)
    expect(parentEntries).not.toContain('escape.txt')
    expect((await readdir(dest)).sort()).toEqual(['safe.txt'])
  })

  test('skips symlink entries', async () => {
    const dest = join(root, 'links')
    const archive = buildZip([
      { name: 'real.txt', data: new TextEncoder().encode('ok') },
      { name: 'link.txt', data: new TextEncoder().encode('real.txt'), mode: 0o120777 },
    ])
    const result = await extractZipToDirectory(archive, dest)
    expect(result.files).toEqual(['real.txt'])
    expect(result.skipped.some((entry) => entry.includes('symlink'))).toBe(true)
  })

  test('rejects data that is not a ZIP archive', async () => {
    await expect(extractZipToDirectory(new TextEncoder().encode('plain text, not a zip'), join(root, 'nope')))
      .rejects.toThrow('Not a valid ZIP archive')
    expect(looksLikeZip(new TextEncoder().encode('plain text, not a zip'))).toBe(false)
  })

  test('detectTemplateFromFiles labels common project shapes', () => {
    expect(detectTemplateFromFiles(['package.json', 'vite.config.ts', 'src/main.tsx'])).toBe('vite-react')
    expect(detectTemplateFromFiles(['package.json', 'server.js'])).toBe('node-api')
    expect(detectTemplateFromFiles(['index.html', 'style.css'])).toBe('static-site')
    expect(detectTemplateFromFiles(['README.md'])).toBe('imported')
  })
})

// ---------------------------------------------------------------------------
// API-level test: upload an archive and get a working project back
// ---------------------------------------------------------------------------

class Client {
  cookies = new Map<string, string>()
  csrf = ''

  async request(path: string, options: { method?: string; body?: unknown } = {}) {
    const method = options.method ?? 'GET'
    const headers: Record<string, string> = { origin: BASE, accept: 'application/json' }
    const cookieHeader = [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
    if (cookieHeader) headers.cookie = cookieHeader
    if (options.body !== undefined) headers['content-type'] = 'application/json'
    if (method !== 'GET' && this.csrf) headers['x-adnova-csrf'] = this.csrf
    const response = await fetch(`${BASE}${path}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    })
    for (const raw of response.headers.getSetCookie?.() ?? []) {
      const [pair] = raw.split(';')
      const [name, value] = pair.split('=')
      if (name && value !== undefined) this.cookies.set(name.trim(), value.trim())
    }
    const text = await response.text()
    let json: any = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = text
    }
    return { status: response.status, body: json, text }
  }

  async bootstrap() {
    const csrfResponse = await this.request('/api/auth/csrf')
    this.csrf = csrfResponse.body.csrfToken
    return this
  }

  async register(email = `import-${Math.random().toString(36).slice(2, 8)}@example.com`) {
    const response = await this.request('/api/auth/register', {
      method: 'POST',
      body: { email, password: 'password1234' },
    })
    expect([200, 201]).toContain(response.status)
    return this
  }

  async uploadArchive(filename: string, bytes: Uint8Array, fields: Record<string, string> = {}) {
    if (!this.csrf) await this.bootstrap()
    const form = new FormData()
    form.append('file', new File([bytes as BlobPart], filename, { type: 'application/zip' }))
    for (const [key, value] of Object.entries(fields)) form.append(key, value)
    const headers: Record<string, string> = {
      origin: BASE,
      accept: 'application/json',
      'x-adnova-csrf': this.csrf,
    }
    const cookieHeader = [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
    if (cookieHeader) headers.cookie = cookieHeader
    const response = await fetch(`${BASE}/api/projects/import`, { method: 'POST', headers, body: form })
    const text = await response.text()
    let json: any = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = text
    }
    return { status: response.status, body: json, text }
  }
}

describe('project import API', () => {
  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'adnova-import-'))
    serverProc = Bun.spawn([process.execPath, 'server/src/index.ts'], {
      cwd: join(import.meta.dir, '..'),
      env: {
        ...process.env,
        PORT: String(PORT),
        HOST: '127.0.0.1',
        ADNOVA_DATA_DIR: dataDir,
        ADNOVA_MOCK_PROVIDER: '1',
        ADNOVA_ALLOW_REGISTRATION: '1',
        ADNOVA_PUBLIC_URL: BASE,
        NODE_ENV: 'test',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    for (const stream of [serverProc.stdout, serverProc.stderr]) {
      void (async () => {
        const reader = (stream as ReadableStream<Uint8Array>).getReader()
        const decoder = new TextDecoder()
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          serverLog += decoder.decode(value, { stream: true })
        }
      })()
    }
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`${BASE}/api/health`)).ok) return
      } catch {
        /* not up yet */
      }
      await Bun.sleep(250)
    }
    throw new Error(`Server did not start.\n${serverLog}`)
  }, 40_000)

  afterAll(async () => {
    serverProc?.kill('SIGTERM')
    await rm(dataDir, { recursive: true, force: true }).catch(() => undefined)
  })

  test('imports a zipped project into a new workspace', async () => {
    const client = await new Client().bootstrap().then((c) => c.register())
    const archive = zipOf({
      'my-site/': '',
      'my-site/index.html': '<h1>imported site</h1>',
      'my-site/src/app.ts': 'export const app = "imported"',
    })
    const started = await client.uploadArchive('my-site.zip', archive, { name: 'Imported site' })
    expect(started.status).toBe(201)
    expect(started.body.project.name).toBe('Imported site')
    expect(started.body.project.template).toBe('static-site')
    const projectId = started.body.project.id

    const file = await client.request(`/api/projects/${projectId}/file?path=index.html`)
    expect(file.status).toBe(200)
    expect(file.body.content).toBe('<h1>imported site</h1>')

    const nested = await client.request(`/api/projects/${projectId}/file?path=src/app.ts`)
    expect(nested.status).toBe(200)
    expect(nested.body.content).toBe('export const app = "imported"')

    // The project appears in the user's project list.
    const list = await client.request('/api/projects')
    expect(list.body.projects.some((project: { id: string }) => project.id === projectId)).toBe(true)
  }, 30_000)

  test('rejects archives with no importable files and non-zip uploads', async () => {
    const client = await new Client().bootstrap().then((c) => c.register())
    const empty = await client.uploadArchive('empty.zip', zipOf({ 'node_modules/x/index.js': 'x' }))
    expect(empty.status).toBe(400)

    const notZip = await client.uploadArchive('not.zip', new TextEncoder().encode('definitely not a zip'))
    expect(notZip.status).toBe(400)
    expect(String(notZip.body.error)).toContain('not a ZIP')
  }, 30_000)

  test('git import rejects non-git URLs', async () => {
    const client = await new Client().bootstrap().then((c) => c.register())
    for (const url of ['file:///etc/passwd', 'not a url', 'C:\\repos\\project']) {
      const response = await client.request('/api/projects/import/git', {
        method: 'POST',
        body: { url },
      })
      expect(response.status).toBe(400)
    }
    const missing = await client.request('/api/projects/import/git', { method: 'POST', body: {} })
    expect(missing.status).toBe(400)
  }, 30_000)
})
