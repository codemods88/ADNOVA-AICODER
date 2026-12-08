import { inflateSync } from 'node:zlib'

interface DecodedPng {
  width: number
  height: number
  channels: number
  data: Buffer
}

/**
 * Minimal PNG reader for the 8-bit RGB/RGBA screenshots Chrome produces. It
 * exists so a screenshot can be compared with its baseline without adding an
 * image dependency; anything it cannot read falls back to an exact byte check.
 */
function decodePng(buffer: Buffer): DecodedPng | null {
  if (buffer.length < 8 || buffer.readUInt32BE(0) !== 0x89504e47) return null
  let offset = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  const idat: Buffer[] = []

  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const type = buffer.toString('ascii', offset + 4, offset + 8)
    const start = offset + 8
    if (start + length > buffer.length) return null
    const chunk = buffer.subarray(start, start + length)
    if (type === 'IHDR') {
      width = chunk.readUInt32BE(0)
      height = chunk.readUInt32BE(4)
      bitDepth = chunk[8]!
      colorType = chunk[9]!
      interlace = chunk[12]!
    } else if (type === 'IDAT') {
      idat.push(chunk)
    } else if (type === 'IEND') {
      break
    }
    offset = start + length + 4
  }

  if (!width || !height || bitDepth !== 8 || interlace !== 0 || !idat.length) return null
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : colorType === 4 ? 2 : 0
  if (!channels) return null

  let raw: Buffer
  try {
    raw = inflateSync(Buffer.concat(idat))
  } catch {
    return null
  }
  const stride = width * channels
  if (raw.length < (stride + 1) * height) return null
  const out = Buffer.alloc(height * stride)
  let pos = 0
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++]!
    const row = y * stride
    for (let x = 0; x < stride; x++) {
      const value = raw[pos++]!
      const left = x >= channels ? out[row + x - channels]! : 0
      const up = y > 0 ? out[row - stride + x]! : 0
      const upLeft = y > 0 && x >= channels ? out[row - stride + x - channels]! : 0
      let result: number
      switch (filter) {
        case 0:
          result = value
          break
        case 1:
          result = value + left
          break
        case 2:
          result = value + up
          break
        case 3:
          result = value + ((left + up) >> 1)
          break
        case 4: {
          const estimate = left + up - upLeft
          const pa = Math.abs(estimate - left)
          const pb = Math.abs(estimate - up)
          const pc = Math.abs(estimate - upLeft)
          const predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft
          result = value + predictor
          break
        }
        default:
          return null
      }
      out[row + x] = result & 0xff
    }
  }
  return { width, height, channels, data: out }
}

/**
 * Compares two screenshots on a 64×64 sampling grid. A sample counts as
 * different when any channel moves by more than 12/255, which tolerates
 * antialiasing and GPU noise but not a moved block or a colour change.
 */
export function comparePngs(before: Buffer, after: Buffer): { changedPercent: number; samples: number } {
  const a = decodePng(before)
  const b = decodePng(after)
  if (!a || !b) {
    return { changedPercent: before.equals(after) ? 0 : 100, samples: 1 }
  }
  const grid = 64
  let different = 0
  for (let row = 0; row < grid; row++) {
    for (let column = 0; column < grid; column++) {
      const ax = Math.min(a.width - 1, Math.floor(((column + 0.5) / grid) * a.width))
      const ay = Math.min(a.height - 1, Math.floor(((row + 0.5) / grid) * a.height))
      const bx = Math.min(b.width - 1, Math.floor(((column + 0.5) / grid) * b.width))
      const by = Math.min(b.height - 1, Math.floor(((row + 0.5) / grid) * b.height))
      const ai = (ay * a.width + ax) * a.channels
      const bi = (by * b.width + bx) * b.channels
      const dr = Math.abs(a.data[ai]! - b.data[bi]!)
      const dg = Math.abs(
        a.data[ai + Math.min(1, a.channels - 1)]! - b.data[bi + Math.min(1, b.channels - 1)]!,
      )
      const db = Math.abs(
        a.data[ai + Math.min(2, a.channels - 1)]! - b.data[bi + Math.min(2, b.channels - 1)]!,
      )
      if (dr > 12 || dg > 12 || db > 12) different += 1
    }
  }
  return { changedPercent: (different / (grid * grid)) * 100, samples: grid * grid }
}
