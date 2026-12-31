import type { WalletChain } from '../../../config'

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'length' | 'key'>
export type ReceiptAttempt = Readonly<{ version: 1; output: string; sender: string; amount: number }>
const identity = /^(02|03)[a-f0-9]{64}$/i
const outpoint = /^[a-f0-9]{64}\.(0|[1-9][0-9]*)$/
const unavailable = 'This device couldn’t save the receipt check. Free some space, then try again. No import was started.'
function prefix(owner: string, chain: WalletChain) {
  if (!identity.test(owner)) throw Error('Check the active wallet before receiving.')
  return `peacock:receipt-attempt:v1:${chain}:${owner.toLowerCase()}:`
}
function valid(value: unknown): value is ReceiptAttempt {
  if (!value || typeof value !== 'object') return false
  const row = value as ReceiptAttempt
  return row.version === 1 && outpoint.test(row.output) && identity.test(row.sender) && Number.isSafeInteger(row.amount) && row.amount > 0
}
export function readReceiptAttempts(store: Store, owner: string, chain: WalletChain): ReceiptAttempt[] {
  const base = prefix(owner, chain)
  const rows: ReceiptAttempt[] = []
  for (let i = 0; i < store.length; i++) {
    const key = store.key(i)
    if (!key?.startsWith(base)) continue
    const row: unknown = JSON.parse(store.getItem(key) ?? 'null')
    if (!valid(row) || key !== base + row.output) throw Error('Couldn’t read saved receipt checks. Check your wallet activity before receiving again.')
    rows.push(row)
  }
  return rows
}
export function rememberReceiptAttempt(store: Store, owner: string, chain: WalletChain, row: ReceiptAttempt) {
  if (!valid(row)) throw Error('Couldn’t identify this payment.')
  const key = prefix(owner, chain) + row.output
  if (store.getItem(key) !== null) throw Error('This payment needs its original receipt checked.')
  const value = JSON.stringify(row)
  try {
    store.setItem(key, value)
    if (store.getItem(key) !== value) throw Error(unavailable)
  } catch { throw Error(unavailable) }
}
export function forgetReceiptAttempt(store: Store, owner: string, chain: WalletChain, output: string) {
  if (!outpoint.test(output)) throw Error('Couldn’t identify this payment.')
  const key = prefix(owner, chain) + output
  store.removeItem(key)
  if (store.getItem(key) !== null) throw Error('Couldn’t update the saved receipt check.')
}
