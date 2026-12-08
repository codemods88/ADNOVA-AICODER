#!/usr/bin/env bun
/**
 * Install a self-contained headless Chromium for testing the preview picker.
 *
 * Hosts without a browser, root access or Chrome's shared libraries can use the
 * @sparticuz/chromium build. It is installed under the OS temp directory, never
 * added to this repository's dependencies, and includes the NSS libraries it
 * needs (libnss3, libnspr4, libnssutil3).
 *
 * Run: bun scripts/setup-test-chromium.ts
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PACKAGE = '@sparticuz/chromium'
// Pin the browser major version so a later package release does not silently
// change the DevTools behaviour this script verifies.
const PACKAGE_VERSION = '158.0.1'
const installDir = process.env.ADNOVA_CHROMIUM_INSTALL_DIR?.trim() || join(tmpdir(), 'adnova-chromium')
const binaryPath = join(tmpdir(), 'chromium')
const libDir = join(tmpdir(), 'al2023', 'lib')
const fontsDir = join(tmpdir(), 'fonts')
const envPath = join(tmpdir(), 'adnova-chromium.env')

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

async function run(command: string[], cwd: string): Promise<void> {
  const proc = Bun.spawn(command, { cwd, stdout: 'inherit', stderr: 'inherit' })
  const status = await proc.exited
  if (status !== 0) throw new Error(`${command.join(' ')} exited with ${status}`)
}

async function install(): Promise<void> {
  await mkdir(installDir, { recursive: true })
  const packageJson = join(installDir, 'package.json')
  if (!(await Bun.file(packageJson).exists())) {
    await Bun.write(
      packageJson,
      JSON.stringify({ name: 'adnova-chromium-test', private: true, version: '1.0.0' }, null, 2) + '\n',
    )
  }
  console.log(`Installing ${PACKAGE}@${PACKAGE_VERSION} in ${installDir} ...`)
  await run(['bun', 'add', '--exact', `${PACKAGE}@${PACKAGE_VERSION}`], installDir)
}

async function extract(): Promise<void> {
  // The package hard-codes these temp paths. Remove old copies so a restored
  // sandbox always gets a fresh, matching browser and library set.
  await rm(binaryPath, { force: true })
  await rm(join(tmpdir(), 'al2023'), { recursive: true, force: true })
  await rm(fontsDir, { recursive: true, force: true })
  await rm(join(tmpdir(), 'swiftshader'), { recursive: true, force: true })

  const extractor = `
    import chromium, { inflate } from ${JSON.stringify(PACKAGE)}
    import { join } from 'node:path'
    import { tmpdir } from 'node:os'
    const binary = await chromium.executablePath()
    const lib = await inflate(join(process.cwd(), 'node_modules', ${JSON.stringify(PACKAGE)}, 'bin', 'al2023.tar.br'))
    console.log('ADNOVA_CHROMIUM_RESULT=' + JSON.stringify({ binary, lib, fonts: join(tmpdir(), 'fonts') }))
  `
  const proc = Bun.spawn([process.execPath, '-e', extractor], {
    cwd: installDir,
    stdout: 'pipe',
    stderr: 'inherit',
  })
  const stdout = await new Response(proc.stdout).text()
  const status = await proc.exited
  if (status !== 0) throw new Error(`Chromium extraction exited with ${status}`)
  const line = stdout.split('\n').find((entry) => entry.startsWith('ADNOVA_CHROMIUM_RESULT='))
  if (!line) throw new Error(`Chromium extraction produced no result. Output:\n${stdout}`)
  const result = JSON.parse(line.slice('ADNOVA_CHROMIUM_RESULT='.length)) as {
    binary?: string
    lib?: string
    fonts?: string
  }
  if (!result.binary || !result.lib) throw new Error('Chromium extraction returned incomplete paths')
}

async function verify(): Promise<void> {
  const profileDir = await mkdtemp(join(tmpdir(), 'adnova-chromium-probe-'))
  const proc = Bun.spawn(
    [
      binaryPath,
      '--headless=new',
      '--no-sandbox',
      '--no-zygote',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-background-networking',
      '--no-first-run',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      'about:blank',
    ],
    {
      cwd: installDir,
      stdout: 'ignore',
      stderr: 'pipe',
      env: {
        ...process.env,
        LD_LIBRARY_PATH: libDir,
        FONTCONFIG_PATH: fontsDir,
        HOME: tmpdir(),
      } as Record<string, string>,
    },
  )

  const decoder = new TextDecoder()
  let stderr = ''
  let found = false
  const timer = setTimeout(() => {
    try {
      proc.kill('SIGKILL')
    } catch {
      /* already gone */
    }
  }, 15_000)
  try {
    const reader = proc.stderr.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      stderr += decoder.decode(value, { stream: true })
      if (stderr.includes('DevTools listening on ws://')) {
        found = true
        break
      }
      if (stderr.length > 16_000) stderr = stderr.slice(-8_000)
    }
  } catch {
    /* The probe was killed or the pipe closed; the output is checked below. */
  } finally {
    clearTimeout(timer)
    try {
      proc.kill('SIGKILL')
    } catch {
      /* already gone */
    }
    await proc.exited.catch(() => undefined)
    await rm(profileDir, { recursive: true, force: true }).catch(() => undefined)
  }
  if (!found) {
    throw new Error(
      `Chromium did not open a DevTools endpoint.\n` +
        `Check that ${libDir} contains the bundled NSS libraries.\n` +
        stderr.slice(-2000),
    )
  }
}

async function writeEnv(): Promise<void> {
  await Bun.write(
    envPath,
    [
      `export ADNOVA_CHROME_PATH=${shellQuote(binaryPath)}`,
      `export FONTCONFIG_PATH=${shellQuote(fontsDir)}`,
      `export LD_LIBRARY_PATH="${libDir}\${LD_LIBRARY_PATH:+:\$LD_LIBRARY_PATH}"`,
      '',
    ].join('\n'),
  )
}

try {
  await install()
  await extract()
  await verify()
  await writeEnv()
  console.log('')
  console.log(`Chromium ready: ${binaryPath}`)
  console.log(`Bundled libraries: ${libDir}`)
  console.log(`Fonts: ${fontsDir}`)
  console.log('')
  console.log(`Apply the settings to the current shell:\n  source ${envPath}`)
  console.log('Then restart the AD NOVA server so it inherits them.')
} catch (err) {
  console.error(`\nChromium test setup failed: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}
