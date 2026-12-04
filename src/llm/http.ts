import { classifyHttp, parseRetryAfter, SoulError } from '../shared/errors.ts'

export async function httpError(response: Response, operation: string, detailChars = 160, retryAfter = false): Promise<SoulError> {
  const detail = detailChars ? await response.text().catch(() => '') : ''
  const suffix = detailChars ? `: ${detail.slice(0, detailChars)}` : ''
  return new SoulError(
    classifyHttp(response.status, detail),
    `${operation} HTTP ${response.status}${suffix}`,
    retryAfter ? parseRetryAfter(response.headers) : undefined,
  )
}

export async function fetchProvider(fetchImpl: typeof fetch, url: string, init: RequestInit, operation: string, failed = 'failed'): Promise<Response> {
  try {
    return await fetchImpl(url, init)
  } catch (err) {
    const { name, message } = err as Error
    if (name === 'AbortError' || name === 'TimeoutError') throw new SoulError('timeout', `${operation} timeout`)
    throw new SoulError('unavailable', `${operation} ${failed}: ${message}`)
  }
}
