/**
 * Minimal, dependency-free ZIP archive reader used for project import.
 *
 * Only what project archives need: stored (method 0) and deflate (method 8)
 * entries, UTF-8 names, and one-disk archives. ZIP64 archives are rejected
 * with a clear error. Everything else (encryption, symlinks, multi-disk)
 * is skipped or rejected rather than half-extracted.
 */
import { inflateRawSync } from 'node:zlib'
import { join, resolve, sep } from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'

export interface ZipExtractResult {
  /** Written files, workspace-relative, forward slashes. */
  files: string[]
  /** Entries that were deliberately skipped, with the reason. */
  skipped: string[]
  /** Top-level folder name stripped because every entry lived inside it. */
  strippedRoot?: string
}

const EOCD_SIG = 0x06054b50
const CD_SIG = 0x02014b50
const LOCAL_SIG = 0x04034b50

/** Safety limits: code projects are small, node_modules is filtered anyway. */
const MAX_ENTRIES = 20_000
const MAX_TOTAL_UNCOMPRESSED = 512 * 1024 * 1024
const MAX_FILE_BYTES = 256 * 1024 * 1024

/** Entries that never belong in an imported project. */
function isJunkPath(name: string): boolean {
  const lower = name.toLowerCase()
  return (
    lower === '.ds_store' ||
    lower.endsWith('/.ds_store') ||
    lower === 'thumbs.db' ||
    lower.endsWith('/thumbs.db') ||
    lower === '__macosx' ||
    lower.startsWith('__macosx/') ||
    lower.includes('/__macosx/')
  )
}

function isInsideNodeModules(name: string): boolean {
  return name === 'node_modules' || name.startsWith('node_modules/') || name.includes('/node_modules/')
}

/** Rejects absolute paths and traversal, returning a normalised relative path. */
function safeRelativePath(rawName: string, destRoot: string): string | null {
  const normalised = rawName.replace(/\\/g, '/')
  if (!normalised || normalised === '/') return null
  if (normalised.startsWith('/') || /^[a-zA-Z]:/.test(normalised)) return null
  const segments = normalised.split('/').filter((segment) => segment.length > 0 && segment !== '.')
  if (segments.length === 0) return null
  if (segments.some((segment) => segment === '..')) return null
  // Windows reserves device names even with extensions.
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i
  if (segments.some((segment) => reserved.test(segment))) return null
  const candidate = resolve(destRoot, ...segments)
  if (candidate !== destRoot && !candidate.startsWith(destRoot + sep)) return null
  return segments.join('/')
}

/**
 * Detects a single shared top-level folder (what you get when zipping a
 * project folder) and returns its name so entries can be re-rooted.
 */
function detectCommonRoot(names: string[]): string | null {
  if (names.length === 0) return null
  const first = names[0].split('/')[0]
  if (!first) return null
  for (const name of names) {
    const segments = name.split('/')
    if (segments.length < 2 || segments[0] !== first) return null
  }
  return first
}

export async function extractZipToDirectory(
  archive: Uint8Array,
  destRoot: string,
): Promise<ZipExtractResult> {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength)
  const decoder = new TextDecoder('utf-8', { fatal: false })

  // Locate the End Of Central Directory record (scan backwards past any comment).
  let eocd = -1
  const eocdSearchStart = Math.max(0, archive.byteLength - 65_557)
  for (let i = archive.byteLength - 22; i >= eocdSearchStart; i--) {
    if (view.getUint32(i, true) === EOCD_SIG) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('Not a valid ZIP archive (no end-of-central-directory record found)')
  const diskNumber = view.getUint16(eocd + 4, true)
  const totalEntries = view.getUint16(eocd + 10, true)
  const cdOffset = view.getUint32(eocd + 16, true)
  if (diskNumber !== 0) throw new Error('Multi-disk ZIP archives are not supported')
  if (cdOffset === 0xffffffff || totalEntries === 0xffff) {
    throw new Error('ZIP64 archives are not supported; re-create the archive without ZIP64 extensions')
  }
  if (totalEntries > MAX_ENTRIES) {
    throw new Error(`Archive has too many entries (${totalEntries}); the limit is ${MAX_ENTRIES}`)
  }

  // First pass: read all central-directory names to detect a common root folder.
  interface Entry {
    name: string
    flags: number
    method: number
    compSize: number
    uncompSize: number
    localOffset: number
    externalAttrs: number
  }
  const entries: Entry[] = []
  let cursor = cdOffset
  for (let index = 0; index < totalEntries; index++) {
    if (cursor + 46 > archive.byteLength || view.getUint32(cursor, true) !== CD_SIG) {
      throw new Error('Corrupt ZIP archive (bad central directory entry)')
    }
    const flags = view.getUint16(cursor + 8, true)
    const method = view.getUint16(cursor + 10, true)
    const compSize = view.getUint32(cursor + 20, true)
    const uncompSize = view.getUint32(cursor + 24, true)
    const nameLen = view.getUint16(cursor + 28, true)
    const extraLen = view.getUint16(cursor + 30, true)
    const commentLen = view.getUint16(cursor + 32, true)
    const externalAttrs = view.getUint32(cursor + 38, true)
    const localOffset = view.getUint32(cursor + 42, true)
    const name = decoder.decode(archive.subarray(cursor + 46, cursor + 46 + nameLen))
    entries.push({ name, flags, method, compSize, uncompSize, localOffset, externalAttrs })
    cursor += 46 + nameLen + extraLen + commentLen
  }

  const realNames = entries
    .map((entry) => entry.name)
    .filter((name) => !isJunkPath(name) && !isInsideNodeModules(name) && !name.endsWith('/'))
  const commonRoot = detectCommonRoot(realNames)

  const result: ZipExtractResult = { files: [], skipped: [] }
  let totalWritten = 0
  const seenDirs = new Set<string>()

  const ensureDir = async (relativeDir: string) => {
    if (seenDirs.has(relativeDir)) return
    await mkdir(relativeDir === '' ? destRoot : join(destRoot, relativeDir), {
      recursive: true,
      mode: 0o750,
    })
    seenDirs.add(relativeDir)
  }

  for (const entry of entries) {
    if (isJunkPath(entry.name)) {
      result.skipped.push(`${entry.name} (system junk)`)
      continue
    }
    if (isInsideNodeModules(entry.name)) {
      result.skipped.push(`${entry.name} (node_modules)`)
      continue
    }
    if (entry.flags & 0x1) {
      result.skipped.push(`${entry.name} (encrypted)`)
      continue
    }
    const relative = safeRelativePath(entry.name, destRoot)
    if (!relative) {
      result.skipped.push(`${entry.name} (unsafe path)`)
      continue
    }
    const isDirectory = entry.name.endsWith('/') || relative === ''
    // Re-root a single shared top-level folder into the workspace itself.
    const stripped =
      commonRoot && relative.startsWith(`${commonRoot}/`) ? relative.slice(commonRoot.length + 1) : relative
    if (!stripped) {
      if (isDirectory) continue
      result.skipped.push(`${entry.name} (unsafe path)`)
      continue
    }

    if (isDirectory) {
      await ensureDir(stripped)
      continue
    }

    // Unix-mode symlinks are skipped: importing one into the workspace could
    // point outside the sandbox.
    if (((entry.externalAttrs >> 16) & 0o170000) === 0o120000) {
      result.skipped.push(`${entry.name} (symlink)`)
      continue
    }

    if (entry.method !== 0 && entry.method !== 8) {
      result.skipped.push(`${entry.name} (unsupported compression method ${entry.method})`)
      continue
    }
    if (entry.uncompSize > MAX_FILE_BYTES) {
      result.skipped.push(`${entry.name} (file too large)`)
      continue
    }
    if (totalWritten + entry.uncompSize > MAX_TOTAL_UNCOMPRESSED) {
      throw new Error(
        `Archive expands beyond the ${Math.round(MAX_TOTAL_UNCOMPRESSED / 1024 / 1024)} MB import limit`,
      )
    }

    // Read the local file header to find where the data actually starts.
    if (entry.localOffset + 30 > archive.byteLength || view.getUint32(entry.localOffset, true) !== LOCAL_SIG) {
      throw new Error(`Corrupt ZIP archive (bad local header for ${entry.name})`)
    }
    const localNameLen = view.getUint16(entry.localOffset + 26, true)
    const localExtraLen = view.getUint16(entry.localOffset + 28, true)
    const dataStart = entry.localOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + entry.compSize
    if (dataEnd > archive.byteLength) {
      throw new Error(`Corrupt ZIP archive (truncated data for ${entry.name})`)
    }
    const compressed = archive.subarray(dataStart, dataEnd)

    let content: Uint8Array
    if (entry.method === 0) {
      content = compressed
    } else {
      try {
        content = inflateRawSync(compressed)
      } catch {
        result.skipped.push(`${entry.name} (corrupt deflate stream)`)
        continue
      }
    }
    if (content.byteLength !== entry.uncompSize) {
      result.skipped.push(`${entry.name} (size mismatch)`)
      continue
    }

    const parent = stripped.includes('/') ? stripped.slice(0, stripped.lastIndexOf('/')) : ''
    await ensureDir(parent)
    await writeFile(join(destRoot, ...stripped.split('/')), content, { mode: 0o640 })
    totalWritten += content.byteLength
    result.files.push(stripped)
  }

  result.strippedRoot = commonRoot ?? undefined
  return result
}

/**
 * Detects the project type from the extracted files so the workspace gets a
 * useful template label. Purely informational, shown as a badge in the UI.
 */
export function detectTemplateFromFiles(files: string[]): string {
  const top = new Set(files.map((file) => (file.includes('/') ? file.slice(0, file.indexOf('/')) : file)))
  if (top.has('package.json')) {
    if (files.some((file) => /^vite\.config\.(ts|js)$/.test(file))) return 'vite-react'
    if (files.some((file) => /^server\.(ts|js|mjs|cjs)$/.test(file))) return 'node-api'
    return 'node-api'
  }
  if (top.has('index.html')) return 'static-site'
  return 'imported'
}

/** Small helper used by tests: does the archive look like a ZIP at all? */
export function looksLikeZip(archive: Uint8Array): boolean {
  // Local file header "PK\x03\x04" or an empty archive EOCD "PK\x05\x06".
  return (
    (archive.length > 4 && archive[0] === 0x50 && archive[1] === 0x4b && archive[2] === 0x03 && archive[3] === 0x04) ||
    (archive.length > 4 && archive[0] === 0x50 && archive[1] === 0x4b && archive[2] === 0x05 && archive[3] === 0x06)
  )
}
