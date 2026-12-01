/** How long a read may take: one begun on a path that is not there would otherwise hang for good, holding a connection. */
export const GET_MS = 20_000
/** The one read that is a whole history (every message, tool output included): over a relayed path it takes minutes, not seconds. */
export const EXPORT_MS = 5 * 60_000
/** How long this read may take. */
export const readLimit = (path: string) => (path.split('?')[0] === '/api/export' ? EXPORT_MS : GET_MS)

/**
 * The bytes of a good answer that is a whole file, as a Blob, with the limit as an idle limit: `ms` without a single
 * byte arriving calls `abort` (a stream that stalls half way is an error, never a short file), but a transfer that is
 * slow and steady, as a home upload over a relayed path is, goes on for as long as it takes. The bytes are not read
 * as text: they pass through to the Blob as they are. `onProgress` hears how much has come (0–1) when the answer said
 * its length.
 */
export async function readBlobIdle(res: Response, ms: number, abort: () => void, onProgress?: (part: number) => void): Promise<Blob> {
  if (!res.body) return res.blob()
  const total = Number(res.headers.get('content-length')) || 0
  let got = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const rearm = () => {
    clearTimeout(timer)
    timer = setTimeout(abort, ms)
  }
  rearm()
  try {
    const counted = res.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          rearm()
          got += chunk.byteLength
          if (total && onProgress) onProgress(Math.min(1, got / total))
          controller.enqueue(chunk)
        },
      }),
    )
    const type = res.headers.get('content-type')
    return await new Response(counted, type ? { headers: { 'content-type': type } } : undefined).blob()
  } finally {
    clearTimeout(timer)
  }
}
