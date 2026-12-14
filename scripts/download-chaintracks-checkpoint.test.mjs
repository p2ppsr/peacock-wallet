import { expect, it, vi } from 'vitest'
import { downloadCheckpoint } from './download-chaintracks-checkpoint.mjs'

const closed = new TypeError('terminated', { cause: { code: 'UND_ERR_SOCKET' } })
const url = 'https://checkpoint.invalid/data'

it('discards an interrupted body and downloads a fresh response once', async () => {
  const request = vi.fn().mockResolvedValueOnce({ ok: true, arrayBuffer: async () => { throw closed } })
    .mockResolvedValueOnce(new Response(new Uint8Array([4, 8])))
  expect(await downloadCheckpoint(url, request)).toEqual(new Uint8Array([4, 8]))
  expect(request).toHaveBeenCalledTimes(2)
  expect(request.mock.calls[0][1].signal).not.toBe(request.mock.calls[1][1].signal)
})

it('propagates another socket failure after a single retry', async () => {
  const request = vi.fn().mockRejectedValue(closed)
  await expect(downloadCheckpoint(url, request)).rejects.toThrow('terminated')
  expect(request).toHaveBeenCalledTimes(2)
})

it('does not retry HTTP or certificate failures', async () => {
  const request = vi.fn().mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockRejectedValueOnce(new TypeError('certificate', { cause: { code: 'CERT_HAS_EXPIRED' } }))
  await expect(downloadCheckpoint(url, request)).rejects.toThrow('403')
  await expect(downloadCheckpoint(url, request)).rejects.toThrow('certificate')
  expect(request).toHaveBeenCalledTimes(2)
})
