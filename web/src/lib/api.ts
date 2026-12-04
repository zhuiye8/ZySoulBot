// 管理后台 API。业务记录沿用服务端契约；视图模型仅声明 HTTP 接口附加的字段。
import type {
  ActiveActivity, ApprovalRecord, BodyState, CapabilityRecord, DesireRecord, EmotionCause,
  MemoryItem as StoredMemory, RelationRecord, SoulStore, StoredMessage, TraceEntry, WorkRecord,
} from '../../../src/shared/ports.ts'

export type { ApprovalRecord, BodyState, DesireRecord, EmotionCause, StoredMessage }
export type TraceItem = TraceEntry
export type MemoryItem = StoredMemory & { clarity?: number }
export type CapabilityItem = CapabilityRecord & { doc: string }
export type WorkItem = WorkRecord & { hasAudio: boolean }
export type ThreadSummary = ReturnType<SoulStore['listThreads']>[number]

export interface BotSummary {
  id: string
  name: string
  summary: string
  energy: number
  mood: { p: number; a: number; d: number }
  activity: ActiveActivity | null
  hasTransport: boolean
  hasTts: boolean
  hasSinging: boolean
  activeDesires: number
  pendingTodos: number
}

export interface RelationView extends RelationRecord {
  displayName: string
  lastContactAt: string | null
  sharedStories: Array<{ id: string; text: string; createdAt?: string } | string>
}

export interface StickerItem {
  key: string
  file: string
  emotions: string[]
  tags?: string[]
  description?: string
  enabled?: boolean
  uses?: number
}

export interface PublicCredential {
  name: string
  label: string
  provider: string
  providerName?: string
  why?: string
  howto?: string
  fields: Array<{ key: string; label: string; type: 'text' | 'secret'; required: boolean; placeholder?: string }>
  filled: boolean
  filledAt: string | null
  maskedValues: Record<string, string>
}

export interface OverviewResponse {
  bot: {
    id: string
    name: string
    summary: string
    proactivityEnabled: boolean
    hasTransport: boolean
    hasTts: boolean
    hasSinging: boolean
  }
  body: BodyState
  bodyFacts: string
  kpis: {
    todayTurns: number
    activeDesires: number
    todayTokens: number
    todayCostCny: number
    cacheHitRate: number
    pendingApprovals: number
    missingCredentials: number
  }
  budget: { allowed: boolean; used: number; limit: number }
  pendingApproval: ApprovalRecord | null
  missingCredentials: PublicCredential[]
  recentCauses: EmotionCause[]
  recentMemories: MemoryItem[]
  recentWorks: WorkItem[]
  recentTraces: TraceItem[]
}

export type TokenStats = ReturnType<SoulStore['tokenStatsSince']>

export interface TokensResponse {
  today: TokenStats
  week: TokenStats
  daily: ReturnType<SoulStore['tokenDailySeries']>
  budget: { allowed: boolean; used: number; limit: number }
}

let csrfToken = ''

export function setCsrfToken(token: string): void {
  csrfToken = token
}

async function fetchApi(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  const method = (init.method ?? 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD' && csrfToken) {
    headers.set('X-CSRF-Token', csrfToken)
  }
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }
  const res = await fetch(path, { ...init, headers, credentials: 'include' })
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({ error: `HTTP ${res.status}` })) as { error?: string }
    throw new Error(errBody.error || `HTTP ${res.status}`)
  }
  return res
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  return (await fetchApi(path, init)).json() as Promise<T>
}

function botPath(id: string, route: string): string {
  return `/api/bots/${encodeURIComponent(id)}/${route}`
}

function json(method: string, body: object): RequestInit {
  return { method, body: JSON.stringify(body) }
}

export const api = {
  me: () => request<{ authenticated: boolean; csrf?: string }>('/api/me'),
  login: (password: string) => request<{ ok: boolean; csrf: string }>('/api/login', json('POST', { password })),
  logout: () => request<{ ok: boolean }>('/api/logout', { method: 'POST' }),
  changePassword: (currentPassword: string, nextPassword: string) =>
    request<{ ok: boolean; csrf: string }>('/api/password', json('POST', { currentPassword, nextPassword })),

  bots: () => request<{ bots: BotSummary[] }>('/api/bots'),
  overview: (id: string) => request<OverviewResponse>(botPath(id, 'overview')),
  body: (id: string) => request<{ state: BodyState; facts: string; causes: EmotionCause[] }>(botPath(id, 'body')),
  desires: (id: string) => request<{ desires: DesireRecord[] }>(botPath(id, 'desires')),
  desireOp: (id: string, did: string, op: 'boost' | 'abandon' | 'resume') =>
    request<{ ok: boolean; desire: DesireRecord }>(botPath(id, `desires/${encodeURIComponent(did)}/${op}`), { method: 'POST' }),
  diary: (id: string, date?: string) =>
    request<{ dates: string[]; activeDate: string | null; content: string | null }>(
      botPath(id, `diary${date ? `?date=${encodeURIComponent(date)}` : ''}`),
    ),
  approvals: (id: string) => request<{ pending: ApprovalRecord | null; history: ApprovalRecord[] }>(botPath(id, 'approvals')),
  approvalOp: (id: string, aid: string, op: 'approve' | 'reject') =>
    request<{ ok: boolean; status: string }>(botPath(id, `approvals/${encodeURIComponent(aid)}/${op}`), { method: 'POST' }),

  memories: (id: string, q = '') =>
    request<{ query: string; items: MemoryItem[] }>(botPath(id, `memories?q=${encodeURIComponent(q)}&limit=80`)),
  deleteMemory: (id: string, mid: string) =>
    request<{ ok: boolean }>(botPath(id, `memories/${encodeURIComponent(mid)}`), { method: 'DELETE' }),
  relations: (id: string) => request<{ relations: RelationView[] }>(botPath(id, 'relations')),
  threads: (id: string) =>
    request<{ threads: ThreadSummary[] }>(botPath(id, 'threads')),
  messages: (id: string, threadKey: string) =>
    request<{ threadKey: string; messages: StoredMessage[] }>(botPath(id, `messages?threadKey=${encodeURIComponent(threadKey)}&limit=100`)),
  wipe: (id: string, confirm: string) =>
    request<{ ok: boolean }>(botPath(id, 'wipe'), json('POST', { confirm })),

  works: (id: string) => request<{ works: WorkItem[]; hasSinging: boolean; hasTts: boolean }>(botPath(id, 'works')),
  stickers: (id: string) => request<{ enabled: boolean; items: StickerItem[] }>(botPath(id, 'stickers')),
  uploadSticker: (id: string, form: FormData) =>
    request<{ ok: boolean; sticker: StickerItem }>(botPath(id, 'stickers'), { method: 'POST', body: form }),
  deleteSticker: (id: string, key: string) =>
    request<{ ok: boolean }>(botPath(id, `stickers/${encodeURIComponent(key)}`), { method: 'DELETE' }),
  ttsPreviewBlob: async (id: string, text: string, opts?: { emotion?: string; tone?: string }): Promise<Blob> => {
    const payload = json('POST', {
      text,
      ...(opts?.emotion ? { emotion: opts.emotion } : {}),
      ...(opts?.tone?.trim() ? { tone: opts.tone.trim() } : {}),
    })
    const res = await fetchApi(botPath(id, 'tts/preview'), {
      ...payload,
      headers: { 'X-CSRF-Token': csrfToken },
    })
    return res.blob()
  },

  persona: (id: string) =>
    request<{ name: string; summary: string; staticPromptChars: number; activityCount: number; files: Record<string, string> }>(
      botPath(id, 'persona'),
    ),
  savePersonaFile: (id: string, file: string, content: string) =>
    request<{ ok: boolean; staticPromptChars: number; activityCount: number }>(botPath(id, 'persona'), json('PUT', { file, content })),
  capabilities: (id: string) => request<{ capabilities: CapabilityItem[] }>(botPath(id, 'capabilities')),
  toggleCapability: (id: string, name: string, status: 'active' | 'disabled') =>
    request<{ ok: boolean }>(botPath(id, `capabilities/${encodeURIComponent(name)}/status`), json('POST', { status })),
  credentials: (id: string) => request<{ credentials: PublicCredential[] }>(botPath(id, 'credentials')),
  fillCredential: (id: string, name: string, values: Record<string, string>) =>
    request<{ ok: boolean; resumedDesireIds: string[] }>(botPath(id, `credentials/${encodeURIComponent(name)}`), json('PUT', { values })),
  deleteCredential: (id: string, name: string) =>
    request<{ ok: boolean }>(botPath(id, `credentials/${encodeURIComponent(name)}`), { method: 'DELETE' }),

  tokens: (id: string) => request<TokensResponse>(botPath(id, 'tokens')),
  traces: (id: string, limit = 100) => request<{ traces: TraceItem[] }>(botPath(id, `traces?limit=${limit}`)),
}
