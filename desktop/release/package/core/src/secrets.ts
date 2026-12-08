import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * Provider credentials are encrypted at rest with AES-256-GCM. The key comes
 * from ADNOVA_SECRET_KEY when set; otherwise a random key file is created
 * with 0600 permissions next to the database.
 */
export class SecretBox {
  private key: Buffer

  constructor(secretKey?: string, keyFile?: string) {
    if (secretKey && secretKey.length >= 16) {
      this.key = scryptSync(secretKey, 'adnova-secrets-v1', 32)
      return
    }
    const path = keyFile ?? join(process.cwd(), '.adnova', 'secret.key')
    this.key = loadOrCreateKey(path)
  }

  encrypt(plaintext: string): string {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return `v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${enc.toString('base64url')}`
  }

  decrypt(payload: string): string {
    if (!payload.startsWith('v1:')) {
      throw new Error('Unsupported secret payload format')
    }
    const [, ivB64, tagB64, dataB64] = payload.split(':')
    if (!ivB64 || !tagB64 || !dataB64) throw new Error('Malformed secret payload')
    const decipher = createDecipheriv(
      'aes-256-gcm',
      this.key,
      Buffer.from(ivB64, 'base64url'),
    )
    decipher.setAuthTag(Buffer.from(tagB64, 'base64url'))
    return Buffer.concat([
      decipher.update(Buffer.from(dataB64, 'base64url')),
      decipher.final(),
    ]).toString('utf8')
  }
}

function loadOrCreateKey(path: string): Buffer {
  if (existsSync(path)) {
    const raw = readFileSync(path, 'utf8').trim()
    if (raw.length >= 32) return Buffer.from(raw, 'base64url')
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const key = randomBytes(32)
  writeFileSync(path, key.toString('base64url'), { mode: 0o600 })
  try {
    chmodSync(path, 0o600)
  } catch {
    /* best effort on filesystems without POSIX modes */
  }
  return key
}
