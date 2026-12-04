export function requestSignal(timeoutMs: number, caller?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return caller ? AbortSignal.any([caller, timeout]) : timeout
}

export function jsonPost(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }
}

// Exiting the iterator cancels a Fetch body or destroys a Node HTTP response.
// Keep the first bytes for previews; binary downloads reject received > maxBytes.
export async function readBoundedBytes(body: AsyncIterable<Uint8Array> | null, maxBytes: number) {
  const chunks: Uint8Array[] = []
  let received = 0
  if (!body) return { bytes: Buffer.alloc(0), received }
  try {
    for await (const chunk of body) {
      const remaining = maxBytes - received
      received += chunk.byteLength
      if (chunk.byteLength > remaining) {
        if (remaining > 0) chunks.push(chunk.subarray(0, remaining))
        break
      }
      chunks.push(chunk)
    }
  } catch (error) {
    // A failed cancellation cannot invalidate bytes already read up to the cap.
    if (received <= maxBytes) throw error
  }
  return { bytes: Buffer.concat(chunks), received }
}
