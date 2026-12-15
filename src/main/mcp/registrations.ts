import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { writeDurable } from '../remote/durable'
import type { Registrations } from './claude'

/**
 * The evidence `addToClaudeCode` needs before it replaces anything (#193): the MCP entries
 * Huntgry itself added, per Claude account, in `userData/mcp/registrations.json` as
 * `{ "<account>": { "<name>": "<url>" } }`. `account` is the config folder the `claude` child
 * runs with (`default` for `~/.claude`), so an entry made for one account never vouches for
 * another. No secret is stored here. Electron-free.
 */
type Saved = Record<string, Record<string, string>>

export class RegistrationStore implements Registrations {
  constructor(
    private file: string,
    private account: string
  ) {}

  private async load(): Promise<Saved> {
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8')) as unknown
      return typeof parsed === 'object' && parsed !== null ? (parsed as Saved) : {}
    } catch {
      return {}
    }
  }

  private async save(all: Saved): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true })
    await writeDurable(this.file, `${JSON.stringify(all, null, 2)}\n`)
  }

  async owns(name: string, url: string): Promise<boolean> {
    return (await this.load())[this.account]?.[name] === url
  }

  async record(name: string, url: string): Promise<void> {
    const all = await this.load()
    all[this.account] = { ...(all[this.account] ?? {}), [name]: url }
    await this.save(all)
  }

  async forget(name: string): Promise<void> {
    const all = await this.load()
    const mine = { ...(all[this.account] ?? {}) }
    delete mine[name]
    all[this.account] = mine
    await this.save(all)
  }
}
