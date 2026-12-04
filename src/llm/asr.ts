// MiniMax and Whisper use multipart audio, with provider-specific language placement.
import { SoulError } from '../shared/errors.ts'
import type { AsrPort } from '../shared/ports.ts'
import { resolveEnvValue } from '../shared/time.ts'
import { requestSignal } from '../transport/http.ts'
import { httpError } from './http.ts'

export interface AsrOptions {
  provider?: 'openai' | 'minimax'
  baseUrl?: string
  apiKey: string
  model?: string
  language?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

export function createAsrAdapter(opts: AsrOptions): AsrPort {
  const minimax = opts.provider === 'minimax'
  const base = minimax ? (opts.baseUrl || 'https://api.minimax.cn') : (opts.baseUrl ?? '')
  const url = base.replace(/\/+$/, '') + (minimax ? '/v1/speech_to_text' : '/audio/transcriptions')
  const model = minimax ? (opts.model || 'asr-1.0') : (opts.model ?? 'whisper-1')
  const timeoutMs = opts.timeoutMs ?? (minimax ? 60_000 : 25_000)
  const key = resolveEnvValue(opts.apiKey)
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch

  return {
    id: minimax ? 'minimax-asr' : 'openai-asr',
    async transcribe(req) {
      if (!key) throw new SoulError('auth', `${minimax ? 'minimax' : 'openai'} asr api key missing`)
      const form = new FormData()
      const headers: Record<string, string> = { Authorization: `Bearer ${key}` }
      const blob = new Blob([new Uint8Array(req.audio)], { type: req.mimeType ?? 'audio/mpeg' })
      form.append('file', blob, req.filename ?? 'voice.mp3')
      form.append('model', model)
      if (minimax) headers.language = opts.language || 'zh'
      else if (opts.language) form.append('language', opts.language)

      const response = await fetchImpl(url, { method: 'POST', headers, body: form, signal: requestSignal(timeoutMs, req.signal) })
      if (!response.ok) throw await httpError(response, minimax ? 'MiniMax ASR' : 'ASR')
      const data = await response.json() as { text?: string; base_resp?: { status_code?: number; status_msg?: string } }
      if (minimax && data?.base_resp?.status_code) {
        throw new SoulError('protocol', `MiniMax ASR code ${data.base_resp.status_code}: ${String(data.base_resp.status_msg ?? '').slice(0, 120)}`)
      }
      return String(data?.text ?? '').trim()
    },
  }
}
