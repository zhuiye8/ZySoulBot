// 统一语音合成适配器（实现 TtsPort）：支持火山豆包 ICL 2.0（SSE 流）、OpenAI 兼容 /audio/speech 与自托管 HTTP。
import { randomUUID } from 'node:crypto'
import { SoulError } from '../shared/errors.ts'
import { resolveEnvValue } from '../shared/time.ts'
import { jsonPost, requestSignal } from '../transport/http.ts'
import { fetchProvider, httpError } from './http.ts'
import type { BotConfig } from '../shared/config.ts'
import type { AffectKind, TtsPort, TtsSynthRequest } from '../shared/ports.ts'

const DEFAULT_TIMEOUT_MS = 90_000
const MAX_TTS_TEXT = 400

// 不同情绪对应的动态语速与火山豆包 ICL 2.0 语气指令（neutral 回落至各 Bot 配置基线，避免生气也被强套“温柔缓慢”）
export const EMOTION_PROSODY: Record<Exclude<AffectKind, 'neutral'>, { speechRate: number; contextText: string }> = {
  conflict: { speechRate: 8, contextText: '语气冷淡克制，带着明显的不高兴和认真生气地说' },
  annoyed: { speechRate: 6, contextText: '语速偏快干脆，带着一点不耐烦和烦躁地说' },
  hurt: { speechRate: -15, contextText: '声音轻柔低落，带着明显的委屈和受伤的感觉说' },
  rejected: { speechRate: -12, contextText: '声音略微低落疏离，带着被推开后的失落感说' },
  sadness: { speechRate: -16, contextText: '语调低沉缓慢，带着淡淡的难过和叹息说' },
  guilty: { speechRate: -10, contextText: '声音轻轻的，带着愧疚和不好意思的语气说' },
  uneasy: { speechRate: -5, contextText: '语气略带犹豫和保持距离的感觉说' },
  praised: { speechRate: 6, contextText: '语气轻快明朗，带着开心和笑意说' },
  affection: { speechRate: -4, contextText: '语气柔和温暖，带着亲近和轻声笑意说' },
  humor: { speechRate: 10, contextText: '语调活泼轻快，带着一点俏皮和笑意说' },
  curiosity: { speechRate: 8, contextText: '语调明亮上扬，带着好奇和兴致勃勃的感觉说' },
  boredom: { speechRate: -18, contextText: '声音慵懒轻软，带着一点困意和提不起劲的感觉慢慢说' },
}

export function resolveVolcProsody(
  req: TtsSynthRequest,
  cfg: { speechRate: number; contextTexts?: string[] },
): { speechRate: number; contextTexts?: string[] } {
  const customTone = req.tone?.trim()
  const emo = req.emotion && req.emotion !== 'neutral' ? EMOTION_PROSODY[req.emotion] : null
  const baseRate = emo ? emo.speechRate : cfg.speechRate
  const speechRate = Math.max(-50, Math.min(100, Math.round(baseRate + (req.speechRateDelta ?? 0))))
  const contextTexts = customTone
    ? [customTone]
    : (emo ? [emo.contextText] : (cfg.contextTexts?.length ? cfg.contextTexts : undefined))
  return { speechRate, contextTexts }
}

export type TtsConfig = NonNullable<BotConfig['tts']>

export interface TtsAdapterDeps {
  fetchImpl?: typeof fetch
}

function volcAudio(raw: string, format: string) {
  const chunks: Buffer[] = []
  for (const row of raw.split('\n')) {
    const line = row.trim()
    if (!line.startsWith('data:')) continue
    let frame: { code?: number; message?: string; data?: string }
    try {
      frame = JSON.parse(line.slice(5))
    } catch {
      continue
    }
    const code = frame.code ?? 0
    if (code !== 0 && code !== 20000000) {
      throw new SoulError('protocol', `volc tts code ${code}: ${String(frame.message ?? '').slice(0, 120)}`)
    }
    if (frame.data) chunks.push(Buffer.from(frame.data, 'base64'))
  }
  if (!chunks.length) throw new SoulError('protocol', 'volc tts returned no audio')
  return { bytes: Buffer.concat(chunks), mimeType: format === 'wav' ? 'audio/wav' : 'audio/mpeg' }
}

export function createTtsAdapter(cfg: TtsConfig, deps: TtsAdapterDeps = {}): TtsPort {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch
  const base = cfg.baseUrl.replace(/\/+$/, '')
  const key = cfg.provider === 'local' ? '' : resolveEnvValue(cfg.apiKey)
  const operation = `${cfg.provider} tts`

  return {
    id: cfg.provider === 'volc' ? 'volc' : `${cfg.provider}-tts`,
    async synth(req) {
      if (cfg.provider !== 'local' && !key) throw new SoulError('auth', `${operation} api key missing (check ENV variable)`)
      const text = req.text.trim().slice(0, MAX_TTS_TEXT)
      if (!text) throw new SoulError('protocol', 'tts text empty')
      const signal = requestSignal(cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS, req.signal)
      let url: string
      let init: RequestInit
      if (cfg.provider === 'volc') {
        url = `${base}/api/v3/tts/unidirectional/sse`
        const prosody = resolveVolcProsody(req, cfg)
        init = jsonPost({
          user: { uid: 'zysoulbot' },
          req_params: {
            text,
            speaker: cfg.speaker,
            audio_params: { format: cfg.format, sample_rate: cfg.sampleRate, speech_rate: prosody.speechRate },
            ...(prosody.contextTexts?.length ? { context_texts: prosody.contextTexts } : {}),
          },
        }, { 'X-Api-Key': key, 'X-Api-Resource-Id': cfg.resourceId, 'X-Api-Request-Id': randomUUID() })
      } else if (cfg.provider === 'openai') {
        url = `${base}/audio/speech`
        const emotion = req.emotion && req.emotion !== 'neutral' ? EMOTION_PROSODY[req.emotion] : undefined
        const multiplier = 1 + (emotion?.speechRate ?? 0) / 200
        const speed = Math.max(0.5, Math.min(2.0, Number((cfg.speed * multiplier).toFixed(2))))
        init = jsonPost({
          model: cfg.model,
          voice: cfg.voice,
          input: text,
          response_format: cfg.format,
          speed,
        }, { Authorization: `Bearer ${key}` })
      } else {
        url = `${base}${cfg.path}`
        const fields = { text, ...cfg.query }
        init = cfg.method === 'GET' ? { method: 'GET' } : jsonPost(fields)
        if (cfg.method === 'GET') url += `?${new URLSearchParams(fields)}`
      }

      const res = await fetchProvider(fetchImpl, url, { ...init, signal }, operation, 'fetch failed')
      if (!res.ok) throw await httpError(res, operation, cfg.provider === 'local' ? 0 : 160)
      if (cfg.provider === 'volc') return volcAudio(await res.text().catch(() => ''), cfg.format)

      let mimeType: string
      if (cfg.provider === 'local') {
        const type = (res.headers.get('content-type') ?? '').toLowerCase()
        if (type.includes('json')) {
          const data = await res.json().catch(() => null) as { audio?: string; mime?: string } | null
          if (!data?.audio) throw new SoulError('protocol', 'local tts json missing audio')
          return { bytes: Buffer.from(data.audio, 'base64'), mimeType: data.mime ?? 'audio/wav' }
        }
        mimeType = /mpeg|mp3/.test(type) ? 'audio/mpeg' : 'audio/wav'
      } else {
        mimeType = { wav: 'audio/wav', opus: 'audio/ogg', mp3: 'audio/mpeg' }[cfg.format]
      }
      const bytes = new Uint8Array(await res.arrayBuffer())
      if (!bytes.length) throw new SoulError('protocol', `${operation} returned empty audio`)
      return { bytes, mimeType }
    },
  }
}
