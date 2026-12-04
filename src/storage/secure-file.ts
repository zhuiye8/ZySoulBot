import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export function tightenPermissions(filePath: string): void {
  try {
    chmodSync(filePath, 0o600)
  } catch {
    // Windows 忽略 chmod
  }
}

export function writeAtomicSecure(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  try {
    tightenPermissions(tmp)
    renameSync(tmp, filePath)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* preserve the original failure */ }
    throw error
  }
  tightenPermissions(filePath)
}
