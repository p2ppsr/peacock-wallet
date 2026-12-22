import { setTimeout as wait } from 'node:timers/promises'

const transient = new Set(['UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'])

/** A dropped socket can also interrupt the body after successful response headers. */
export async function downloadCheckpoint(source, request = fetch) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await request(source, { signal: AbortSignal.timeout(120000) })
      if (!response.ok) throw new Error(`Checkpoint download failed (${response.status}) for ${source}`)
      return new Uint8Array(await response.arrayBuffer())
    } catch (error) {
      if (attempt > 0 || (error?.name !== 'TimeoutError' && !transient.has(error?.cause?.code))) throw error
      console.warn('Interrupted checkpoint transfer. Retrying once.')
      await wait(1000)
    }
  }
}
