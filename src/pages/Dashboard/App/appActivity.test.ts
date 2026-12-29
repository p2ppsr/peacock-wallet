import type { ListActionsArgs, WalletAction } from '@bsv/sdk'
import { describe, expect, it, vi } from 'vitest'
import { readAppActivity } from './appActivity'

const fixture = (count: number) => {
  const rows = Array.from({ length: count }, (_, index) => ({
    txid: String(index).padStart(64, '0'), status: 'unproven',
  } as WalletAction))
  const listActions = vi.fn(async ({ offset, limit }: ListActionsArgs) => ({
    totalActions: rows.length,
    actions: rows.slice(offset, offset + limit),
  }))
  const controller = new AbortController()
  const read = (max: number) => readAppActivity({ listActions }, 'wallet.test', 'store.example', max, controller.signal)
  return { rows, listActions, controller, read }
}

describe('app activity refresh', () => {
  it('shows the newest window first, stays in the selected app and reloads older rows too', async () => {
    const { read, rows, listActions } = fixture(23)
    expect(await read(10)).toEqual({ actions: rows.slice(13).reverse(), allShown: false })
    expect(await read(20)).toEqual({ actions: rows.slice(3).reverse(), allShown: false })
    rows[3] = { ...rows[3], status: 'completed' }
    expect((await read(20)).actions[19].status).toBe('completed')
    expect(await read(30)).toEqual({ actions: [...rows].reverse(), allShown: true })
    expect(listActions).toHaveBeenLastCalledWith(expect.objectContaining({
      labels: ['admin originator store.example'], includeOutputs: true, offset: 10,
    }), 'wallet.test')
  })

  it('keeps paging bounded and complete, with no duplicated actions', async () => {
    const { read, rows, listActions } = fixture(227)
    expect(await read(230)).toEqual({ actions: [...rows].reverse(), allShown: true })
    expect(listActions.mock.calls.map(([args]) => args.offset)).toEqual([0, 10, 110, 210])
  })

  it('distinguishes empty activity from missing, changed or unavailable pages', async () => {
    const { read, listActions } = fixture(0)
    expect(await read(10)).toEqual({ actions: [], allShown: true })
    listActions.mockRejectedValueOnce(new Error('offline'))
    await expect(read(10)).rejects.toThrow('offline')
    listActions.mockResolvedValueOnce({ actions: [], totalActions: 1 })
    await expect(read(10)).rejects.toThrow()
    listActions.mockResolvedValueOnce({ actions: [], totalActions: 12 })
    await expect(read(10)).rejects.toThrow()
  })

  it('cannot keep reading from the old wallet after a context change', async () => {
    const { read, controller, listActions } = fixture(21)
    const result = read(20)
    controller.abort()
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(listActions).toHaveBeenCalledTimes(1)
  })
})
