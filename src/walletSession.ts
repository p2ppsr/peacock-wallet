import { WalletSessionError, type WalletInterface, type WalletSessionRegistry } from '@bsv/sdk'
import { watchBalanceAction } from './walletBalanceActivity'
import type { NormalizedHeaders } from './walletBridgeOrigin'

/** A cancelled build must never become the selected wallet when its setup resumes. */
export function assertWalletSessionEpoch(expected: number, current: number): void {
  if (expected !== current) throw new WalletSessionError()
}

/** Guard the concrete raw wallet beneath permissions, including after an awaited prompt. */
export function guardWalletSessionEffects(wallet: WalletInterface, assertCurrent: () => void): WalletInterface {
  return new Proxy(wallet, {
    get(target, property) {
      const value = Reflect.get(target, property, target)
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        assertCurrent()
        if (property === 'createAction' || property === 'signAction' || property === 'abortAction') {
          const reference = (args[0] as { reference?: string })?.reference
          return watchBalanceAction(target, property, reference, () => value.apply(target, args))
        }
        return value.apply(target, args)
      }
    }
  })
}

/** Browser sessions retain the scheme. Native clients retain Originator-only compatibility. */
export function walletSessionOriginScope(headers: NormalizedHeaders, originator: string): string {
  if (!headers.origin) return `native:${originator}`
  const url = new URL(headers.origin)
  if (!['http:', 'https:'].includes(url.protocol) || url.origin === 'null' || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new WalletSessionError('Invalid wallet session origin.', 'WALLET_SESSION_INVALID')
  }
  return url.origin
}

/** Recheck after queueing, scheduling and any caller-side asynchronous verification. */
export function resolveWalletSession(
  registry: WalletSessionRegistry,
  token: string,
  originator: string,
  scope: string
): WalletInterface {
  return registry.resolve(token, originator, scope)
}
