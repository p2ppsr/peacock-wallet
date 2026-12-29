import type { WalletAction, WalletInterface } from '@bsv/sdk'

export const PAGE_SIZE = 10

// listActions returns oldest first. Refresh the full visible window together
// so a status change on an older page doesn't leave a stale row behind.
export async function readAppActivity(
  wallet: Pick<WalletInterface, 'listActions'>,
  originator: string,
  domain: string,
  limit: number,
  signal: AbortSignal,
) {
  const read = (offset: number, count: number) => wallet.listActions({
    labels: [`admin originator ${domain}`],
    labelQueryMode: 'any',
    includeInputs: true,
    includeOutputs: true,
    offset,
    limit: count,
  }, originator)
  const first = await read(0, PAGE_SIZE)
  const total = first.totalActions
  const start = Math.max(0, total - limit)
  const actions: WalletAction[] = []
  let offset = start

  while (offset < total) {
    signal.throwIfAborted()
    const page = offset === 0 ? first : await read(offset, Math.min(100, total - offset))
    if (page.totalActions !== total || !page.actions.length || offset + page.actions.length > total) {
      throw new Error('Activity changed during refresh.')
    }
    actions.push(...page.actions)
    offset += page.actions.length
  }
  return { actions: actions.reverse(), allShown: start === 0 }
}
