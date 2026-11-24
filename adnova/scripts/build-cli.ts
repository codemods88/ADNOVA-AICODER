/** Compiles the CLI into a standalone binary at dist/adnova. */
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

const root = join(import.meta.dir, '..')
const outDir = join(root, 'dist')
await mkdir(outDir, { recursive: true })
const outfile = join(outDir, process.platform === 'win32' ? 'adnova.exe' : 'adnova')

const result = await Bun.build({
  entrypoints: [join(root, 'cli', 'src', 'index.ts')],
  compile: {
    outfile,
  },
})

if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}
console.log(`Built ${outfile}`)
