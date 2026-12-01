import { normalizeBridgeOriginatorValue } from './walletBridgeOrigin'

function pauseKey(origin: string): string {
  return 'wallet.paused-app.v1.' + normalizeBridgeOriginatorValue(origin)
}

export function isAppPaused(storage: Pick<Storage, 'getItem'>, origin: string): boolean {
  return storage.getItem(pauseKey(origin)) === '1'
}

export function setAppPaused(storage: Pick<Storage, 'getItem' | 'removeItem' | 'setItem'>, origin: string, paused: boolean): void {
  const key = pauseKey(origin)
  if (paused) storage.setItem(key, '1')
  else storage.removeItem(key)
  if (isAppPaused(storage, origin) !== paused) throw new Error('Could not save the app setting.')
}
