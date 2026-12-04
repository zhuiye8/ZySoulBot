// Mureka 异步唱歌适配器（实现 SingingPort）：
// - POST /v1/song/generate  提交填词/风格/声线生成任务（立即返回 taskId，绝不阻塞聊天）
// - GET  /v1/song/query/{id} 轮询生成状态，拿到音频 URL
// - POST /v1/song/vocal-clone 独立工具函数：上传 15-30s 干声获取 vocal_id
import { z } from 'zod'
import { jsonPost, requestSignal } from '../transport/http.ts'
import { fetchProvider, httpError } from './http.ts'
import { SoulError } from '../shared/errors.ts'
import { resolveEnvValue } from '../shared/time.ts'
import type { SingingCreateReq, SingingPollResult, SingingPort } from '../shared/ports.ts'

const DEFAULT_TIMEOUT_MS = 30_000

export interface MurekaOptions {
  apiKey: string
  baseUrl?: string
  model?: string
  vocalId?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

const GenerateResponseSchema = z.object({
  id: z.string().min(1),
})

const QueryResponseSchema = z.object({
  id: z.string().optional(),
  status: z.string(),
  failed_reason: z.string().nullable().optional(),
  choices: z.array(z.object({
    url: z.string().url().optional(),
    flac_url: z.string().url().optional(),
    duration: z.number().optional(),
  })).optional(),
})

const VocalCloneResponseSchema = z.object({
  vocal_id: z.string().min(1),
})

function mapMurekaStatus(raw: string): SingingPollResult['status'] {
  switch (raw.toLowerCase()) {
    case 'preparing':
    case 'queued':
      return 'pending'
    case 'running':
    case 'streaming':
      return 'processing'
    case 'succeeded':
      return 'succeeded'
    default:
      return 'failed'
  }
}

export function createMurekaAdapter(opts: MurekaOptions): SingingPort {
  const base = (opts.baseUrl ?? 'https://api.mureka.cn').replace(/\/+$/, '')
  const apiKey = resolveEnvValue(opts.apiKey)
  const defaultModel = opts.model ?? 'auto'
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS

  const headers = { Authorization: `Bearer ${apiKey}` }
  async function songRequest(operation: string, path: string, init: RequestInit, caller?: AbortSignal): Promise<unknown> {
    const signal = requestSignal(timeoutMs, caller)
    const res = await fetchProvider(fetchImpl, base + path, { ...init, signal }, operation)
    if (!res.ok) throw await httpError(res, operation, 180, true)
    try {
      return await res.json()
    } catch {
      throw new SoulError('protocol', `${operation} returned invalid JSON`)
    }
  }

  return {
    id: 'mureka',
    async createSong(req: SingingCreateReq) {
      const lyrics = req.lyrics.trim()
      if (!lyrics) throw new SoulError('protocol', 'mureka lyrics empty')
      const vocalId = req.vocalId ?? opts.vocalId
      const payload = {
        lyrics,
        model: defaultModel,
        prompt: req.style?.trim() || 'gentle acoustic folk, soft luminous melody, clear female vocal',
        ...(vocalId ? { vocal_id: vocalId } : {}),
      }
      const raw = await songRequest('mureka createSong', '/v1/song/generate', jsonPost(payload, headers), req.signal)
      const parsed = GenerateResponseSchema.safeParse(raw)
      if (!parsed.success) throw new SoulError('protocol', 'mureka createSong missing task id')
      return { taskId: parsed.data.id }
    },

    async pollSong(taskId, callerSignal) {
      const path = `/v1/song/query/${encodeURIComponent(taskId)}`
      const raw = await songRequest('mureka pollSong', path, { method: 'GET', headers }, callerSignal)
      const parsed = QueryResponseSchema.safeParse(raw)
      if (!parsed.success) throw new SoulError('protocol', 'mureka pollSong schema mismatch')
      const data = parsed.data
      const status = mapMurekaStatus(data.status)
      if (status === 'succeeded') {
        const choice = data.choices?.find((c) => c.url || c.flac_url)
        if (!choice?.url && !choice?.flac_url) {
          return { status: 'failed', error: 'mureka succeeded without audio url' }
        }
        return {
          status: 'succeeded',
          audioUrl: choice.url ?? choice.flac_url,
          durationSec: choice.duration ? Math.round(choice.duration / (choice.duration > 1000 ? 1000 : 1)) : undefined,
        }
      }
      if (status === 'failed') {
        return { status: 'failed', error: data.failed_reason ?? `status=${data.status}` }
      }
      return { status }
    },
  }
}

export async function cloneMurekaVocal(opts: {
  apiKey: string
  baseUrl?: string
  audioBytes: Uint8Array
  filename: string
  mimeType?: string
  description?: string
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}): Promise<{ vocalId: string }> {
  const base = (opts.baseUrl ?? 'https://api.mureka.cn').replace(/\/+$/, '')
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  const form = new FormData()

  const blob = new Blob([new Uint8Array(opts.audioBytes)], { type: opts.mimeType ?? 'audio/mpeg' })
  form.append('file', blob, opts.filename)
  if (opts.description) form.append('description', opts.description)

  let res: Response
  try {
    res = await fetchImpl(`${base}/v1/song/vocal-clone`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${opts.apiKey}` },
      body: form,
      signal: opts.signal ?? AbortSignal.timeout(60_000),
    })
  } catch (e) {
    throw new SoulError('unavailable', `mureka vocal-clone failed: ${(e as Error).message}`)
  }

  if (!res.ok) throw await httpError(res, 'mureka vocal-clone')
  const parsed = VocalCloneResponseSchema.safeParse(await res.json())
  if (!parsed.success) throw new SoulError('protocol', 'mureka vocal-clone missing vocal_id')
  return { vocalId: parsed.data.vocal_id }
}
