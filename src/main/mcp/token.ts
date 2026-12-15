import { randomBytes } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Cipher } from '../remote/credentials'
import { writeDurable } from '../remote/durable'

/**
 * The MCP server's bearer token (#193): 32 random bytes (base64url), encrypted with the app's
 * `Cipher` (`safeStorage` in the app) at `userData/mcp/token.json`, mode 0600. Created when
 * the server is first turned on; `rotate()` replaces it, which locks out every client holding
 * the old one (the server reads the token on every request). Electron-free.
 */

export const TOKEN_FILE = 'token.json'

export type TokenRead = { status: 'none' } | { status: 'ok'; token: string } | { status: 'unreadable'; error: string }

export const newToken = (): string => randomBytes(32).toString('base64url')

export class McpTokenStore {
  constructor(
    private dir: string,
    private cipher: Cipher
  ) {}

  get file(): string {
    return join(this.dir, TOKEN_FILE)
  }

  async read(): Promise<TokenRead> {
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'none' }
      return { status: 'unreadable', error: 'The MCP token file cannot be read. Regenerate the token.' }
    }
    try {
      const parsed = JSON.parse(raw) as { version?: unknown; blob?: unknown }
      if (parsed.version !== 1 || typeof parsed.blob !== 'string') throw new Error('format')
      if (!this.cipher.available()) throw new Error('cipher')
      const token = this.cipher.decrypt(Buffer.from(parsed.blob, 'base64'))
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('shape')
      return { status: 'ok', token }
    } catch {
      return { status: 'unreadable', error: 'The MCP token cannot be decrypted on this Mac. Regenerate the token.' }
    }
  }

  /** The saved token, or a new one saved first (no file yet, or an unreadable one). */
  async ensure(): Promise<string> {
    const current = await this.read()
    return current.status === 'ok' ? current.token : this.rotate()
  }

  /** A new token, saved durably before it is returned. */
  async rotate(): Promise<string> {
    if (!this.cipher.available()) throw new Error('Encrypted storage is not available on this Mac, so the MCP token cannot be saved.')
    const token = newToken()
    const blob = this.cipher.encrypt(token).toString('base64')
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
    await writeDurable(this.file, `${JSON.stringify({ version: 1, blob }, null, 2)}\n`)
    return token
  }
}
