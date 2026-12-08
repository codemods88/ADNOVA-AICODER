import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { PreviewBaselines } from '../server/src/baselines'
import { comparePngs } from '../server/src/visual'

let root = ''

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'adnova-visual-'))
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}

/** Builds an 8-bit RGBA PNG whose pixels come from the supplied function. */
function png(width: number, height: number, pixel: (x: number, y: number) => [number, number, number]): Buffer {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1)
    raw[row] = 0
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(x, y)
      const at = row + 1 + x * 4
      raw[at] = r
      raw[at + 1] = g
      raw[at + 2] = b
      raw[at + 3] = 255
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

describe('screenshot comparison', () => {
  test('identical images compare as unchanged and a recoloured block is detected', () => {
    const white = png(64, 64, () => [255, 255, 255])
    const same = png(64, 64, () => [255, 255, 255])
    expect(comparePngs(white, same).changedPercent).toBe(0)

    const changed = png(64, 64, (x, y) => (x < 32 && y < 32 ? [0, 0, 0] : [255, 255, 255]))
    const percent = comparePngs(white, changed).changedPercent
    expect(percent).toBeGreaterThan(20)
    expect(percent).toBeLessThan(30)
  })

  test('falls back to bytes when an image cannot be decoded', () => {
    const pngBytes = png(4, 4, () => [10, 20, 30])
    expect(comparePngs(pngBytes, pngBytes).changedPercent).toBe(0)
    expect(comparePngs(Buffer.from('not a png'), pngBytes).changedPercent).toBe(100)
  })
})

describe('per-route visual baselines', () => {
  test('creates a baseline, then reports same, changed and updated', async () => {
    const baselines = new PreviewBaselines(join(root, 'baselines'))
    const white = png(64, 64, () => [255, 255, 255])
    const changed = png(64, 64, (x, y) => (x < 32 && y < 32 ? [0, 0, 0] : [255, 255, 255]))

    const first = await baselines.compare('prj_visual', '/', white)
    expect(first.status).toBe('new')
    expect(first.baselineAt).toBeGreaterThan(0)

    expect((await baselines.compare('prj_visual', '/', white)).status).toBe('same')

    const drift = await baselines.compare('prj_visual', '/', changed)
    expect(drift.status).toBe('changed')
    expect(drift.changedPercent).toBeGreaterThan(20)

    const updated = await baselines.compare('prj_visual', '/', changed, true)
    expect(updated.status).toBe('updated')
    expect((await baselines.compare('prj_visual', '/', changed)).status).toBe('same')

    // Routes are separate and sanitised into their own files.
    expect((await baselines.compare('prj_visual', '/pricing?ref=ad', white)).status).toBe('new')
    expect((await baselines.compare('prj_visual', '/pricing?ref=ad', white)).status).toBe('same')
  })
})
