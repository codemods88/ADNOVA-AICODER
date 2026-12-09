import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { LocalCommandRunner, ToolRegistry, type ToolCall, type ToolHost } from '@adnova/core'

let root: string
const registry = new ToolRegistry()

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'adnova-tools-'))
  await writeFile(join(root, 'README.md'), '# Demo\n\nhello world\n')
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(join(root, 'src', 'index.ts'), 'export const value = 1\n')
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

function call(name: string, args: Record<string, unknown>, id = 'call_1'): ToolCall {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } }
}

function host(overrides: Partial<ToolHost> = {}): ToolHost {
  return {
    workspace: root,
    runner: new LocalCommandRunner({ cwd: root, env: { PATH: process.env.PATH ?? '' } }),
    requestApproval: async () => true,
    ...overrides,
  }
}

describe('artifacts and integrations', () => {
  test('saves an artifact through the host sink', async () => {
    const saved: Array<Record<string, unknown>> = []
    const result = await registry.execute(
      call('create_artifact', { title: 'Plan', kind: 'doc', content: '# Plan\n\nShip it.' }),
      host({
        saveArtifact: async (artifact) => {
          saved.push(artifact as unknown as Record<string, unknown>)
          return { id: 'art_1', title: artifact.title }
        },
      }),
    )
    expect(result.ok).toBe(true)
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({ title: 'Plan', kind: 'doc' })
    expect(result.output).toContain('art_1')
  })

  test('refuses artifacts when no store is configured', async () => {
    const result = await registry.execute(call('create_artifact', { title: 'x', content: 'y' }), host())
    expect(result.ok).toBe(false)
    expect(result.blocked).toBe(true)
  })

  test('lists named project data with its kind and size', async () => {
    const result = await registry.execute(
      call('list_project_data', {}),
      host({
        listProjectData: async () => [
          { id: 'art_1', title: 'metrics.csv', kind: 'table', bytes: 42, updatedAt: 1 },
          { id: 'art_2', title: 'notes.md', kind: 'doc', bytes: 120, updatedAt: 2 },
        ],
      }),
    )
    expect(result.ok).toBe(true)
    expect(result.output).toContain('metrics.csv (table, 42 chars, id art_1)')
    expect(result.output).toContain('notes.md (doc, 120 chars, id art_2)')
  })

  test('reads project data in pages', async () => {
    const result = await registry.execute(
      call('read_project_data', { name: 'notes.md', offset: '2', limit: '5' }),
      host({
        readProjectData: async () => ({
          id: 'art_2',
          title: 'notes.md',
          kind: 'doc',
          bytes: 16,
          updatedAt: 2,
          content: '0123456789abcdef',
        }),
      }),
    )
    expect(result.ok).toBe(true)
    expect(result.output).toContain('Project data "notes.md" (doc, 16 chars)')
    expect(result.output).toContain('23456')
    expect(result.output).toContain('Next offset: 7 of 16')
  })

  test('refuses project data when no library is configured', async () => {
    const list = await registry.execute(call('list_project_data', {}), host())
    expect(list.ok).toBe(false)
    expect(list.blocked).toBe(true)
    const read = await registry.execute(call('read_project_data', { name: 'notes.md' }), host())
    expect(read.ok).toBe(false)
    expect(read.blocked).toBe(true)
  })

  test('refuses GitHub when no account is connected', async () => {
    const result = await registry.execute(
      call('github', { action: 'list_issues', repo: 'owner/name' }),
      host(),
    )
    expect(result.ok).toBe(false)
    expect(result.blocked).toBe(true)
  })

  test('rejects malformed GitHub repositories', async () => {
    const result = await registry.execute(
      call('github', { action: 'list_issues', repo: '../../etc' }),
      host({ githubToken: 'ghp_test' }),
    )
    expect(result.ok).toBe(false)
    expect(result.output).toContain('owner/name')
  })
})

describe('filesystem tools', () => {
  test('lists files with a directory structure', async () => {
    const result = await registry.execute(call('list_files', { path: '.', depth: 2 }), host())
    expect(result.ok).toBe(true)
    expect(result.output).toContain('README.md')
    expect(result.output).toContain('src/')
    expect(result.output).toContain('src/index.ts')
  })

  test('reads and writes files', async () => {
    const write = await registry.execute(
      call('write_file', { path: 'src/new.ts', content: 'export const x = 2\n' }),
      host(),
    )
    expect(write.ok).toBe(true)
    const read = await registry.execute(call('read_file', { path: 'src/new.ts' }), host())
    expect(read.output).toContain('export const x = 2')

    const file = await readFile(join(root, 'src', 'new.ts'), 'utf8')
    expect(file).toContain('x = 2')
  })

  test('returns a line range when asked', async () => {
    await writeFile(join(root, 'lines.txt'), 'one\ntwo\nthree\nfour\n')
    const result = await registry.execute(
      call('read_file', { path: 'lines.txt', startLine: 2, endLine: 3 }),
      host(),
    )
    expect(result.output).toBe('two\nthree')
  })

  test('replaces a unique snippet and rejects ambiguous ones', async () => {
    await writeFile(join(root, 'replace.txt'), 'alpha\nbeta\ngamma\n')
    const ok = await registry.execute(
      call('replace_in_file', { path: 'replace.txt', search: 'beta', replace: 'BETA' }),
      host(),
    )
    expect(ok.ok).toBe(true)
    expect(await readFile(join(root, 'replace.txt'), 'utf8')).toContain('BETA')

    await writeFile(join(root, 'dupes.txt'), 'same\nsame\n')
    const ambiguous = await registry.execute(
      call('replace_in_file', { path: 'dupes.txt', search: 'same', replace: 'diff' }),
      host(),
    )
    expect(ambiguous.ok).toBe(false)
    expect(ambiguous.output).toContain('appears 2 times')
  })

  test('blocks path traversal', async () => {
    const result = await registry.execute(call('read_file', { path: '../../etc/passwd' }), host())
    expect(result.ok).toBe(false)
    expect(result.blocked).toBe(true)
    expect(result.output).toContain('escapes the workspace')
  })

  test('refuses to write credentials into a project', async () => {
    const result = await registry.execute(
      call('write_file', { path: 'config.ts', content: 'export const key = "sk-abcdefghijklmnopqrstuvwxyz0123"' }),
      host(),
    )
    expect(result.ok).toBe(false)
    expect(result.blocked).toBe(true)
    expect(result.output).toContain('Refusing')
    await expect(stat(join(root, 'config.ts'))).rejects.toBeDefined()
  })

  test('requires approval before overwriting an existing file', async () => {
    let asked = false
    const denied = await registry.execute(
      call('write_file', { path: 'README.md', content: 'overwritten' }),
      host({
        requestApproval: async () => {
          asked = true
          return false
        },
      }),
    )
    expect(asked).toBe(true)
    expect(denied.denied).toBe(true)
    expect(await readFile(join(root, 'README.md'), 'utf8')).toContain('hello world')
  })

  test('deletes only after approval', async () => {
    await writeFile(join(root, 'temp.txt'), 'x')
    const denied = await registry.execute(
      call('delete_file', { path: 'temp.txt' }),
      host({ requestApproval: async () => false }),
    )
    expect(denied.denied).toBe(true)
    expect((await stat(join(root, 'temp.txt'))).isFile()).toBe(true)

    const approved = await registry.execute(call('delete_file', { path: 'temp.txt' }), host())
    expect(approved.ok).toBe(true)
    await expect(stat(join(root, 'temp.txt'))).rejects.toBeDefined()
  })
})

describe('command execution', () => {
  test('runs a command inside the workspace and reports the exit code', async () => {
    const result = await registry.execute(call('run_command', { command: 'echo adnova-ok && pwd' }), host())
    expect(result.ok).toBe(true)
    expect(result.output).toContain('adnova-ok')
    // Git Bash prints MSYS-style paths (/tmp/...) for a Windows temp dir, so
    // match the workspace's basename rather than the native path spelling.
    expect(result.output).toContain(basename(root))
    expect(result.output).toContain('exit=0')
  })

  test('reports a non-zero exit code without throwing', async () => {
    const result = await registry.execute(call('run_command', { command: 'exit 3' }), host())
    expect(result.ok).toBe(false)
    expect(result.output).toContain('exit=3')
  })

  test('asks for approval before a risky command and honours denial', async () => {
    const reasons: string[] = []
    const result = await registry.execute(
      call('run_command', { command: 'rm -rf src' }),
      host({
        requestApproval: async (request) => {
          reasons.push(request.reason)
          return false
        },
      }),
    )
    expect(reasons.length).toBe(1)
    expect(reasons[0]).toContain('approval')
    expect(result.denied).toBe(true)
    expect((await stat(join(root, 'src'))).isDirectory()).toBe(true)
  })

  test('blocks destructive host commands outright', async () => {
    const result = await registry.execute(call('run_command', { command: 'mkfs.ext4 /dev/sda' }), host())
    expect(result.ok).toBe(false)
    expect(result.blocked).toBe(true)
  })

  test('searches file contents', async () => {
    const result = await registry.execute(call('search', { pattern: 'hello world' }), host())
    expect(result.ok).toBe(true)
    expect(result.output).toContain('README.md')
  })
})

describe('git tool', () => {
  test('initialises and commits through the tool boundary', async () => {
    const init = await registry.execute(call('git', { args: 'init -b main' }), host())
    expect(init.ok).toBe(true)
    await registry.execute(call('git', { args: 'add -A' }), host())
    const commit = await registry.execute(
      call('git', { args: 'commit -m "initial commit" -c user.name=Test -c user.email=test@example.com' }),
      host(),
    )
    // `git commit` rejects -c after the subcommand; use a working invocation.
    const proper = await registry.execute(
      call('git', { args: '-c user.name=Test -c user.email=test@example.com commit -m "initial commit"' }),
      host(),
    )
    expect(commit.ok || proper.ok).toBe(true)
    const status = await registry.execute(call('git', { args: 'status --porcelain' }), host())
    expect(status.ok).toBe(true)
  })
})

describe('ask_user tool', () => {
  test('returns the answer the host collected', async () => {
    const seen: Array<{ callId: string; question: string; options: string[] }> = []
    const result = await registry.execute(
      call('ask_user', { question: 'Which auth flow?', options: ['Email + password', 'SSO'] }),
      host({
        askUser: async (request) => {
          seen.push(request)
          return 'SSO'
        },
      }),
    )
    expect(seen).toHaveLength(1)
    expect(seen[0]!.question).toBe('Which auth flow?')
    expect(seen[0]!.options).toEqual(['Email + password', 'SSO'])
    expect(seen[0]!.callId).toBeTruthy()
    expect(result.ok).toBe(true)
    expect(result.output).toContain('User answered: SSO')
  })

  test('tells the model when nobody can answer', async () => {
    const result = await registry.execute(call('ask_user', { question: 'Which design?' }), host())
    expect(result.ok).toBe(false)
    expect(result.blocked).toBe(true)
    expect(result.output).toContain('No interactive user is attached')
  })

  test('reports a dismissed question so the run can continue', async () => {
    const result = await registry.execute(
      call('ask_user', { question: 'Which design?' }),
      host({ askUser: async () => null }),
    )
    expect(result.ok).toBe(true)
    expect(result.output).toContain('dismissed the question')
  })

  test('requires a question', async () => {
    const result = await registry.execute(call('ask_user', { question: '  ' }), host())
    expect(result.ok).toBe(false)
    expect(result.output).toContain('question is required')
  })
})

describe('preview capture tool', () => {
  test('reports the console errors and layout problems it found', async () => {
    const seen: Array<{ path: string; fullPage: boolean }> = []
    const result = await registry.execute(
      call('preview', { path: '/pricing', fullPage: 'true' }),
      host({
        capturePreview: async (input) => {
          seen.push(input)
          return {
            url: 'http://127.0.0.1:9/pricing',
            title: 'Pricing',
            viewport: { width: 1280, height: 800 },
            document: { width: 1400, height: 1200 },
            screenshotPath: '/tmp/shot.png',
            screenshotUrl: '/api/projects/prj_1/screenshots/preview-1.png',
            screenshot: { mimeType: 'image/png', base64: 'aGVsbG8=' },
            bytes: 2048,
            console: [
              { level: 'error', text: 'Uncaught TypeError: cannot read properties of undefined' },
              { level: 'warning', text: 'Deprecated API used' },
            ],
            failedRequests: [{ url: '/api/plans', status: 500 }],
            overflow: ['div.plans spans x=0..1400 of 1280px'],
            brokenImages: ['/logo.png'],
            text: 'Plans from £5',
          }
        },
      }),
    )

    expect(seen).toEqual([{ path: '/pricing', fullPage: true }])
    expect(result.ok).toBe(true)
    expect(result.output).toContain('Console: 1 error(s), 1 warning(s)')
    expect(result.output).toContain('[error] Uncaught TypeError: cannot read properties of undefined')
    expect(result.output).toContain('horizontal overflow of 120px')
    expect(result.output).toContain('HTTP 500 /api/plans')
    expect(result.output).toContain('div.plans spans x=0..1400 of 1280px')
    expect(result.output).toContain('Broken images (1): /logo.png')
    expect(result.output).toContain('Screenshot saved: /tmp/shot.png (2 KB)')
    expect(result.output).toContain('Screenshot view: /api/projects/prj_1/screenshots/preview-1.png')
    expect(result.images).toEqual([{ mimeType: 'image/png', base64: 'aGVsbG8=' }])
    expect(result.output).toContain('Visible text: Plans from £5')
  })

  test('clicks and types before capturing, then reports what it did', async () => {
    const seen: Array<{ interactions?: Array<Record<string, string>> }> = []
    const result = await registry.execute(
      call('preview', { click: '#save', type: 'hello', selector: '#email' }),
      host({
        capturePreview: async (input) => {
          seen.push(input)
          return {
            url: 'http://127.0.0.1:9/',
            title: 'Form',
            viewport: { width: 1280, height: 800 },
            document: { width: 1280, height: 800 },
            console: [{ level: 'error', text: 'Uncaught TypeError: after submit' }],
            failedRequests: [],
            overflow: [],
            brokenImages: [],
            text: 'Saved',
            interactions: ['clicked #save', 'typed 5 character(s) into #email'],
          }
        },
      }),
    )

    expect(seen[0]!.interactions).toEqual([
      { type: 'click', selector: '#save' },
      { type: 'type', selector: '#email', text: 'hello' },
    ])
    expect(result.ok).toBe(true)
    expect(result.output).toContain('Interactions: clicked #save; typed 5 character(s) into #email')
    expect(result.output).toContain('Uncaught TypeError: after submit')
  })

  test('reports contrast, tap targets, performance and visual drift', async () => {
    const result = await registry.execute(
      call('preview', { path: '/pricing' }),
      host({
        capturePreview: async () => ({
          url: 'http://127.0.0.1:9/pricing',
          title: 'Pricing',
          viewport: { width: 1280, height: 800 },
          document: { width: 1280, height: 900 },
          console: [],
          failedRequests: [],
          overflow: [],
          brokenImages: [],
          text: 'Plans',
          contrast: ['span "£5" 2.10:1 needs 4.5:1'],
          tapTargets: ['button "Buy" 18x18px'],
          performance: { ttfbMs: 20, loadMs: 350, resources: 4, transferKb: 90 },
          visual: { status: 'changed', changedPercent: 12.34, baselineAt: Date.UTC(2026, 0, 1) },
        }),
      }),
    )
    expect(result.ok).toBe(true)
    expect(result.output).toContain('Contrast problems (1):')
    expect(result.output).toContain('span "£5" 2.10:1 needs 4.5:1')
    expect(result.output).toContain('Small tap targets (1):')
    expect(result.output).toContain('button "Buy" 18x18px')
    expect(result.output).toContain('Performance: TTFB 20 ms · load 350 ms · 4 request(s) · 90 KB transferred')
    expect(result.output).toContain('Visual change: 12.3% of sampled pixels differ')
    expect(result.visual).toEqual({ route: '/pricing', changedPercent: 12.34 })
  })

  test('requires a selector when only type is given', async () => {
    const result = await registry.execute(
      call('preview', { type: 'hello' }),
      host({ capturePreview: async () => {
        throw new Error('should not be called')
      } }),
    )
    expect(result.ok).toBe(false)
    expect(result.output).toContain('selector is required with type')
  })

  test('refuses capture when the host has no preview', async () => {
    const result = await registry.execute(call('preview', {}), host())
    expect(result.ok).toBe(false)
    expect(result.blocked).toBe(true)
  })

  test('rejects absolute URLs instead of rendering them', async () => {
    const result = await registry.execute(call('preview', { path: 'http://evil.test/' }), host({
      capturePreview: async () => {
        throw new Error('should not be called')
      },
    }))
    expect(result.ok).toBe(false)
    expect(result.output).toContain('path must be relative')
  })
})

describe('patch edits', () => {
  test('applies a multi-file unified diff and returns it for review', async () => {
    await writeFile(join(root, 'src', 'index.ts'), 'export const value = 1\n')
    await writeFile(join(root, 'README.md'), '# Demo\n\nhello world\n')
    const patch = [
      '--- a/src/index.ts',
      '+++ b/src/index.ts',
      '@@ -1,1 +1,2 @@',
      '-export const value = 1',
      '+export const value = 2',
      '+export const other = 3',
      '--- a/README.md',
      '+++ b/README.md',
      '@@ -1,3 +1,3 @@',
      ' # Demo',
      ' ',
      '-hello world',
      '+hello AD NOVA',
      '',
    ].join('\n')

    const result = await registry.execute(call('apply_patch', { patch }), host())
    expect(result.ok).toBe(true)
    expect(result.output).toContain('Updated 2 file(s)')
    expect(result.output).toContain('src/index.ts (+2 -1)')
    expect(result.output).toContain('+export const value = 2')
    expect(result.output).toContain('-hello world')
    expect(await readFile(join(root, 'src', 'index.ts'), 'utf8')).toBe(
      'export const value = 2\nexport const other = 3\n',
    )
    expect(await readFile(join(root, 'README.md'), 'utf8')).toBe('# Demo\n\nhello AD NOVA\n')
  })

  test('writes nothing when a hunk does not apply', async () => {
    await writeFile(join(root, 'src', 'index.ts'), 'export const value = 2\n')
    const patch = [
      '--- a/src/index.ts',
      '+++ b/src/index.ts',
      '@@ -1,1 +1,1 @@',
      '-export const value = 999',
      '+export const value = 4',
      '',
    ].join('\n')
    const result = await registry.execute(call('apply_patch', { patch }), host())
    expect(result.ok).toBe(false)
    expect(result.output).toContain('does not apply')
    expect(await readFile(join(root, 'src', 'index.ts'), 'utf8')).toBe('export const value = 2\n')
  })

  test('refuses to create files and points at write_file', async () => {
    const patch = ['--- /dev/null', '+++ b/new.txt', '@@ -0,0 +1,1 @@', '+new file', ''].join('\n')
    const result = await registry.execute(call('apply_patch', { patch }), host())
    expect(result.ok).toBe(false)
    expect(result.output).toContain('write_file')
    await expect(stat(join(root, 'new.txt'))).rejects.toThrow()
  })

  test('rejects paths outside the workspace', async () => {
    const patch = ['--- a/../escape.txt', '+++ b/../escape.txt', '@@ -1,1 +1,1 @@', '-a', '+b', ''].join('\n')
    const result = await registry.execute(call('apply_patch', { patch }), host())
    expect(result.ok).toBe(false)
    expect(result.output.toLowerCase()).toContain('workspace')
  })

  test('shows the change made by replace_in_file', async () => {
    await writeFile(join(root, 'src', 'index.ts'), 'export const value = 2\n')
    const result = await registry.execute(
      call('replace_in_file', { path: 'src/index.ts', search: 'value = 2', replace: 'value = 5' }),
      host(),
    )
    expect(result.ok).toBe(true)
    expect(result.output).toContain('-export const value = 2')
    expect(result.output).toContain('+export const value = 5')
  })
})
