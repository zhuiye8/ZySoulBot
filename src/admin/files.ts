import { readFileSync } from 'node:fs'

export function serveFile(path: string, mimeType: string, cacheControl: string): Response {
  return new Response(new Uint8Array(readFileSync(path)), {
    headers: { 'Content-Type': mimeType, 'Cache-Control': cacheControl },
  })
}
