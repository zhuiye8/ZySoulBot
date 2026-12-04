// 外部服务凭证文件存储适配器（0600 权限收紧 + 排他唯一临时文件原子写，I/O 隔离在 storage 层）。
import { existsSync, readFileSync } from 'node:fs'
import { tightenPermissions, writeAtomicSecure } from './secure-file.ts'
import { CredentialStore } from '../soul/governance/credentials.ts'
import type { CredentialFileBackend } from '../soul/governance/credentials.ts'

export function createFileCredentialBackend(filePath: string): CredentialFileBackend {
  // P2-CRED-01：启动时立即检查并收紧已有凭证文件权限
  if (existsSync(filePath)) {
    tightenPermissions(filePath)
  }
  return {
    path: filePath,
    readText(): string | null {
      if (!existsSync(filePath)) return null
      return readFileSync(filePath, 'utf8')
    },
    writeText: (content) => writeAtomicSecure(filePath, content),
  }
}

export class FileCredentialStore extends CredentialStore {
  constructor(filePath: string) {
    super(createFileCredentialBackend(filePath))
  }
}

export { FileCredentialStore as CredentialStore }
