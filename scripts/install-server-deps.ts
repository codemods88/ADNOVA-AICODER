#!/usr/bin/env bun
/**
 * Installs the system dependencies AD NOVA needs on a bare-metal server:
 *
 *   - Chromium (for preview screenshots, console audit and element picking)
 *   - Node.js + npm (for agent verification of Vite/npm projects)
 *   - Bun (the runtime AD NOVA itself runs on)
 *
 * Run once on the target server as root or with sudo:
 *
 *   bun scripts/install-server-deps.ts
 *
 * It detects the OS and uses the system package manager where possible, with
 * a self-contained @sparticuz/chromium fallback for hosts without root or
 * without Chromium in their repositories.
 *
 * Chromium is installed first because the preview and element-picker features
 * depend on it. Without Chromium, element screenshots are disabled but the
 * rest of AD NOVA still works.
 */

import { mkdir, rm } from 'node:fs/promises'
import { platform, tmpdir, homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

function osRelease(): Record<string, string> {
  const candidates = ['/etc/os-release', '/usr/lib/os-release']
  for (const file of candidates) {
    if (!existsSync(file)) continue
    try {
      const out: Record<string, string> = {}
      for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
        const match = line.match(/^([A-Z_]+)=("(.*)"|(.*))$/)
        if (match) out[match[1]] = match[3] ?? match[4]
      }
      return out
    } catch {
      /* try the next candidate */
    }
  }
  return {}
}

function isRoot(): boolean {
  try {
    return process.getuid?.() === 0
  } catch {
    return false
  }
}

async function run(command: string[], opts: { cwd?: string; sudo?: boolean } = {}): Promise<void> {
  const cmd = opts.sudo && !isRoot() ? ['sudo', ...command] : command
  const proc = Bun.spawn(cmd, { cwd: opts.cwd, stdout: 'inherit', stderr: 'inherit' })
  const status = await proc.exited
  if (status !== 0) throw new Error(`${cmd.join(' ')} exited with ${status}`)
}

async function which(command: string): Promise<string | null> {
  const proc = Bun.spawn(['which', command], { stdout: 'pipe', stderr: 'pipe' })
  const stdout = await new Response(proc.stdout).text()
  const status = await proc.exited
  return status === 0 && stdout.trim() ? stdout.trim() : null
}

const INFO = osRelease()
const ID = (INFO.ID || '').toLowerCase()
const ID_LIKE = (INFO.ID_LIKE || '').toLowerCase()
const isDebian = ID === 'debian' || ID === 'ubuntu' || ID_LIKE.includes('debian') || ID_LIKE.includes('ubuntu')
const isRhel = ID === 'rhel' || ID === 'centos' || ID === 'fedora' || ID_LIKE.includes('rhel') || ID_LIKE.includes('centos') || ID_LIKE.includes('fedora')
const isArch = ID === 'arch' || ID === 'manjaro' || ID_LIKE.includes('arch')
const isMac = platform() === 'darwin'

console.log(`Detected OS: ${ID} (${INFO.PRETTY_NAME ?? platform()}), root: ${isRoot()}`)

/** ------------------------------------------------------------------------
 * 1. Bun
 * ----------------------------------------------------------------------- */

async function ensureBun(): Promise<void> {
  const have = await which('bun')
  if (have) {
    console.log(`Bun already present: ${have}`)
    return
  }
  console.log('Installing Bun ...')
  await run(['bash', '-c', 'curl -fsSL https://bun.sh/install | bash'], { sudo: false })
  console.log('Bun installed. Add ~/.bun/bin to PATH if it is not already.')
}

/** ------------------------------------------------------------------------
 * 2. Node.js + npm
 * ----------------------------------------------------------------------- */

async function ensureNode(): Promise<void> {
  const haveNode = await which('node')
  const haveNpm = await which('npm')
  if (haveNode && haveNpm) {
    console.log(`Node.js already present: ${haveNode}, npm: ${haveNpm}`)
    return
  }

  if (isDebian) {
    console.log('Installing Node.js + npm via apt ...')
    await run(['apt-get', 'update'], { sudo: true })
    await run(['apt-get', 'install', '-y', 'nodejs', 'npm'], { sudo: true })
    return
  }
  if (isRhel) {
    console.log('Installing Node.js + npm via dnf/yum ...')
    const pm = (await which('dnf')) ? 'dnf' : 'yum'
    await run([pm, 'install', '-y', 'nodejs', 'npm'], { sudo: true })
    return
  }
  if (isArch) {
    console.log('Installing Node.js + npm via pacman ...')
    await run(['pacman', '-S', '--noconfirm', 'nodejs', 'npm'], { sudo: true })
    return
  }
  if (isMac) {
    console.log('Installing Node.js + npm via Homebrew ...')
    await run(['brew', 'install', 'node'])
    return
  }

  // Fallback: NodeSource binary install.
  console.log('Installing Node.js via NodeSource ...')
  await run([
    'bash',
    '-c',
    'curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs',
  ])
}

/** ------------------------------------------------------------------------
 * 3. Chromium
 * ----------------------------------------------------------------------- */

async function ensureChromium(): Promise<string | null> {
  const explicit = process.env.ADNOVA_CHROME_PATH
  if (explicit && existsSync(explicit)) {
    console.log(`Chromium already configured via ADNOVA_CHROME_PATH: ${explicit}`)
    return explicit
  }
  for (const name of ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable']) {
    const found = await which(name)
    if (found) {
      console.log(`Chromium already present: ${found}`)
      return found
    }
  }

  if (isDebian) {
    console.log('Installing Chromium via apt ...')
    await run(['apt-get', 'update'], { sudo: true })
    // Chromium needs these shared libraries for headless operation:
    // libnss3, libnspr4, libatk1.0-0, libatk-bridge2.0-0, libcups2, libdrm2,
    // libxkbcommon0, libxcomposite1, libxdamage1, libxfixes3, libpango-1.0-0,
    // libgbm1, libasound2. fonts-liberation ensures readable text rendering.
    await run([
      'apt-get', 'install', '-y',
      'chromium',
      'libnss3',
      'libnspr4',
      'libatk1.0-0',
      'libatk-bridge2.0-0',
      'libcups2',
      'libdrm2',
      'libxkbcommon0',
      'libxcomposite1',
      'libxdamage1',
      'libxfixes3',
      'libpango-1.0-0',
      'libgbm1',
      'libasound2',
      'fonts-liberation',
    ], { sudo: true })
    const found = (await which('chromium')) ?? (await which('chromium-browser'))
    return found ?? null
  }
  if (isRhel) {
    console.log('Installing Chromium via dnf/yum ...')
    const pm = (await which('dnf')) ? 'dnf' : 'yum'
    await run([
      pm, 'install', '-y',
      'chromium',
      'nss',
      'nspr',
      'atk',
      'atk-bridge',
      'cups-libs',
      'libdrm',
      'libxkbcommon',
      'libxcomposite',
      'libXdamage',
      'libXfixes',
      'pango',
      'gbm',
      'alsa-lib',
      'liberation-fonts',
    ], { sudo: true })
    return await which('chromium')
  }
  if (isArch) {
    console.log('Installing Chromium via pacman ...')
    await run([
      'pacman', '-S', '--noconfirm',
      'chromium',
      'nss',
      'nspr',
      'atk',
      'at-spi2-atk',
      'libcups',
      'libdrm',
      'libxkbcommon',
      'libxcomposite',
      'libxdamage',
      'libxfixes',
      'pango',
      'gbm',
      'alsa-lib',
      'ttf-liberation',
    ], { sudo: true })
    return await which('chromium')
  }
  if (isMac) {
    console.log('Installing Chromium via Homebrew ...')
    await run(['brew', 'install', '--cask', 'chromium'])
    const found = '/Applications/Chromium.app/Contents/MacOS/Chromium'
    return existsSync(found) ? found : null
  }

  // Fallback: self-contained @sparticuz/chromium (no root, no system packages needed).
  console.log(
    'No system package manager recognized. Installing self-contained Chromium (@sparticuz/chromium) ...',
  )
  const installDir = join(tmpdir(), 'adnova-chromium')
  await mkdir(installDir, { recursive: true })
  const packageJson = join(installDir, 'package.json')
  if (!(existsSync(packageJson))) {
    await Bun.write(packageJson, JSON.stringify({ name: 'adnova-chromium', private: true, version: '1.0.0' }) + '\n')
  }
  await run(['bun', 'add', '--exact', '@sparticuz/chromium@158.0.1'], { cwd: installDir })

  const extractor = `
    import chromium from ${JSON.stringify('@sparticuz/chromium')}
    console.log(await chromium.executablePath())
  `
  const proc = Bun.spawn([process.execPath, '-e', extractor], { cwd: installDir, stdout: 'pipe', stderr: 'inherit' })
  const stdout = await new Response(proc.stdout).text()
  const status = await proc.exited
  if (status !== 0) throw new Error('Chromium extraction failed')
  const binary = stdout.trim().split('\n').pop()?.trim()
  if (!binary || !existsSync(binary)) throw new Error(`Chromium binary not found at ${binary}`)

  // Write an env file the user can source.
  const envFile = join(homedir(), '.adnova-chromium.env')
  await Bun.write(envFile, `export ADNOVA_CHROME_PATH=${shellQuote(binary)}\n`)
  console.log(`Chromium installed at ${binary}`)
  console.log(`Apply with: source ${envFile}`)
  return binary
}

/** ------------------------------------------------------------------------
 * Main
 * ----------------------------------------------------------------------- */

async function main(): Promise<void> {
  const chromium = await ensureChromium()
  await ensureBun()
  await ensureNode()

  console.log('')
  console.log('=================================================================')
  console.log('System dependencies installed.')
  console.log('')
  if (chromium) {
    console.log(`[OK] Chromium: ${chromium}`)
    console.log('    Preview screenshots, console audit and element picking will work.')
  } else {
    console.log('[WARN] Chromium: not installed')
    console.log('    Element screenshots will be disabled; set ADNOVA_CHROME_PATH to enable.')
  }
  console.log(`[OK] Bun: ${await which('bun') ?? 'not found'}`)
  console.log(`[OK] Node.js: ${await which('node') ?? 'not found'}`)
  console.log(`[OK] npm: ${await which('npm') ?? 'not found'}`)
  console.log('')
  console.log('Then deploy AD NOVA:')
  console.log('  git pull origin main')
  console.log('  bun run build:web')
  console.log('  # restart the server')
  console.log('=================================================================')
}

await main().catch((err) => {
  console.error(`\nServer dependency installation failed: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
