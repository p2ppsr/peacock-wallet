import type { WalletPermissionsManager } from '@bsv/wallet-toolbox-client'
import { isPaperTradeOrigin } from './paperTradeOrigin'

type Action = 'create' | 'increase'
type Lines = NonNullable<Parameters<WalletPermissionsManager['ensureSpendingAuthorization']>[0]['lineItems']>

// Toolbox forwards this array by reference. Only the wallet's own pending edit has
// its identity. Neither the app's reason nor an empty breakdown establishes intent.
const edits = new WeakMap<Lines, { manager: WalletPermissionsManager, satoshis: number, action: Action }>()

export async function requestSpendingLimit(manager: WalletPermissionsManager, originator: string, satoshis: number, action: Action) {
  if (isPaperTradeOrigin(originator)) throw new Error('Approve each PaperTrade payment separately.')
  const lineItems: Lines = []
  edits.set(lineItems, { manager, satoshis, action })
  try {
    return await manager.ensureSpendingAuthorization({
      originator, satoshis, lineItems, seekPermission: true,
      reason: action === 'increase' ? 'Increase spending limit' : 'Create a spending limit'
    })
  } finally {
    edits.delete(lineItems)
  }
}

export function spendingLimitAction(manager: WalletPermissionsManager, request?: { originator: string, lineItems: Lines, authorizationAmount: number }) {
  if (request?.lineItems?.length !== 0 || isPaperTradeOrigin(request.originator)) return undefined
  const edit = edits.get(request.lineItems)
  return edit && edit.manager === manager && edit.satoshis === request.authorizationAmount ? edit.action : undefined
}
