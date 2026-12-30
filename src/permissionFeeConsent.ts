import { validSats } from './utils/walletAmount'
import { normalizeBridgeOriginatorValue } from './walletBridgeOrigin'
import type { PermissionToken, WalletPermissionsManager } from '@bsv/wallet-toolbox-client'

export class PermissionFeeCancelled extends Error {
  constructor() { super('Cancelled before changing saved access.') }
}

export interface FeeDecision {
  manager: WalletPermissionsManager
  action: 'Save access' | 'Save monthly limit' | 'Revoke access'
  requestID?: string
  amount?: number
  origin?: string
  count?: number
}

interface Pending extends FeeDecision {
  decide: (approved: boolean) => void
}

let current: Pending | null = null
const listeners = new Set<() => void>()
export const currentFeeDecision = () => current
export const subscribeFeeDecision = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
function changed() { listeners.forEach(listener => listener()) }

function requestFeeDecision(decision: FeeDecision): Promise<void> {
  // A second click must not enqueue a second funded write.
  if (current) return Promise.reject(new Error('Finish the open access change first.'))
  return new Promise((resolve, reject) => {
    const pending = { ...decision, decide(approved: boolean) {
      if (current !== pending) return
      current = null
      changed()
      if (approved) resolve()
      else reject(new PermissionFeeCancelled())
    } }
    current = pending
    changed()
  })
}

/** Uses published manager operations. Approval is required before the manager can release a caller or create a token. */
export function reviewFundedPermissionChanges(manager: WalletPermissionsManager, ask = requestFeeDecision): void {
  const grant = manager.grantPermission.bind(manager)
  manager.grantPermission = async args => {
    const options = { ...args }
    if (options.amount !== undefined && !validSats(options.amount)) throw new Error('Invalid monthly spending limit.')
    if (!options.ephemeral) await ask({ manager, action: options.amount === undefined ? 'Save access' : 'Save monthly limit', requestID: options.requestID, amount: options.amount })
    return grant(options)
  }
  const group = manager.grantGroupedPermission.bind(manager)
  manager.grantGroupedPermission = async args => {
    const options = structuredClone(args)
    const { protocolPermissions, basketAccess, certificateAccess, spendingAuthorization } = options.granted
    if (spendingAuthorization && !validSats(spendingAuthorization.amount)) throw new Error('Invalid monthly spending limit.')
    const count = (protocolPermissions?.length ?? 0) + (basketAccess?.length ?? 0) + (certificateAccess?.length ?? 0) + Number(!!spendingAuthorization)
    if (count) {
      await ask({ manager, action: 'Save access', requestID: options.requestID, amount: spendingAuthorization?.amount, count })
    }
    return group(options)
  }
  const counterparty = manager.grantCounterpartyPermission.bind(manager)
  manager.grantCounterpartyPermission = async args => {
    const options = structuredClone(args)
    if (options.granted.protocols.length) await ask({ manager, action: 'Save access', requestID: options.requestID, count: options.granted.protocols.length })
    return counterparty(options)
  }
  const revoke = manager.revokePermission.bind(manager)
  manager.revokePermission = async token => {
    const selected = structuredClone(token)
    await ask({ manager, action: 'Revoke access', origin: selected.originator })
    return revoke(selected)
  }
  const revokeMany = manager.revokePermissions.bind(manager)
  manager.revokePermissions = async tokens => {
    const selected = structuredClone(tokens)
    if (selected.length) await ask({ manager, action: 'Revoke access', origin: selected[0].originator })
    const revoked: PermissionToken[] = await revokeMany(selected)
    const revokedIds = new Set(revoked.map(token => `${token.txid}.${token.outputIndex}`))
    if (selected.some(token => !revokedIds.has(`${token.txid}.${token.outputIndex}`))) {
      throw new Error('Only part of the change could be confirmed. Refresh saved access before trying again.')
    }
    return revoked
  }
}

/** The request resolving is independent of whether its durable spending token is readable. */
export async function verifySavedLimit(manager: WalletPermissionsManager, originator: string, amount: number): Promise<boolean> {
  const tokens = await manager.listSpendingAuthorizations({ originator })
  const current = tokens.filter(token => normalizeBridgeOriginatorValue(token.originator) === normalizeBridgeOriginatorValue(originator) &&
    ((token.expiry ?? 0) === 0 || token.expiry > Math.floor(Date.now() / 1000)))
  return current.length > 0 && current.every(token => token.authorizedAmount === amount)
}
