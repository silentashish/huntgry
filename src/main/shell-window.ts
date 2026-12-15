import type { BrowserWindow } from 'electron'

/**
 * The app's own window (the shell with the pages), as `createWindow` made it. Hidden helper
 * windows (the posting loader, the Jobright account window) are BrowserWindows too, so anything
 * that must reach the shell (#193: opening a job for Claude) asks for this one, never
 * `getAllWindows()`.
 */
let shell: BrowserWindow | null = null

export function setShellWindow(win: BrowserWindow): void {
  shell = win
  win.on('closed', () => {
    if (shell === win) shell = null
  })
}

export function shellWindow(): BrowserWindow | null {
  return shell && !shell.isDestroyed() ? shell : null
}
