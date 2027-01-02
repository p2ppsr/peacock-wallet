import type { AbortActionResult, CreateActionResult, WalletInterface } from '@bsv/sdk'

// The permissions manager reserves inputs before asking for approval.
// Hold the UI through the signable handoff, keyed by the concrete wallet.
interface Activity {
  pending: number
  delayed: boolean
}
interface Request {
  timer?: ReturnType<typeof setTimeout>
}
interface WalletState {
  activity: Activity
  requests: Set<Request>
  prepared: Map<string, Request>
}
const idle: Activity = { pending: 0, delayed: false }
const wallets = new WeakMap<WalletInterface, WalletState>()
const subscribers = new Set<() => void>()
export function subscribeToBalanceActivity(change: () => void) {
  subscribers.add(change)
  return () => { subscribers.delete(change) }
}
export function balanceActivity(wallet?: WalletInterface) {
  return wallet && wallets.get(wallet)?.activity || idle
}

function notify(state: WalletState) {
  const pending = state.requests.size
  state.activity = { pending, delayed: pending > 0 && [...state.requests].every(request => request.timer === undefined) }
  for (const change of subscribers) {
    try { change() } catch { /* Rendering must never interrupt a wallet action. */ }
  }
}

export async function watchBalanceAction<T>(
  wallet: WalletInterface, method: 'createAction' | 'signAction' | 'abortAction',
  reference: string | undefined, execute: () => Promise<T>
): Promise<T> {
  const state: WalletState = wallets.get(wallet) ?? { activity: idle, prepared: new Map(), requests: new Set() }
  wallets.set(wallet, state)
  const prepared = method !== 'createAction' && reference ? state.prepared.get(reference) : undefined
  if (prepared) state.prepared.delete(reference)
  const request: Request = prepared ?? {}
  state.requests.add(request)
  // Let a stalled app return to a live, reservation-labelled balance. A later
  // signature or an unrelated payment always gets its own protection.
  clearTimeout(request.timer)
  request.timer = setTimeout(() => {
    request.timer = undefined
    notify(state)
  }, 30_000)
  notify(state)
  let retain = prepared ? reference : undefined
  try {
    const result = await execute()
    if (method === 'createAction') {
      const next = (result as CreateActionResult)?.signableTransaction?.reference
      if (next && !state.prepared.has(next)) retain = next
    } else if (method === 'signAction' || (result as AbortActionResult)?.aborted) {
      retain = undefined
    }
    return result
  } finally {
    if (retain) state.prepared.set(retain, request)
    if (!retain || prepared) {
      // A failed sign or abort may still reserve funds. Keep its reference
      // for a later resolution and refresh availability with a warning.
      clearTimeout(request.timer)
      request.timer = undefined
      if (!retain) state.requests.delete(request)
      notify(state)
    }
  }
}
