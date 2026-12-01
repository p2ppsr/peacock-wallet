import { Transaction } from '@bsv/sdk'
import { isManagedChangeOutput, type BRC38WalletData, type TableOutput } from '@bsv/wallet-toolbox-client'

export interface ArchiveBalanceReview {
  /** What the installed storage balance operation would count. */
  availableSats: number
  /** What can be accounted for using the archived transaction inputs. */
  reconstructedSats: number
  consistent: boolean
}

const availableStatuses = new Set(['completed', 'unproven', 'nosend', 'sending'])

/** Review the archive's own records offline; this does not attest to the live chain. */
export function reviewArchiveBalance({ tables }: BRC38WalletData): ArchiveBalanceReview {
  const review = { availableSats: 0, reconstructedSats: 0, consistent: true }
  const defaultBaskets = new Set(tables.outputBaskets.filter(row => row.name === 'default' && !row.isDeleted).map(row => row.basketId))
  const transactions = new Map(tables.transactions.map(row => [row.transactionId, row]))
  const outputs = new Map<string, (typeof tables.outputs)[number]>()
  for (const output of tables.outputs) {
    if (!output.spendable || !defaultBaskets.has(output.basketId) || !isManagedChangeOutput(output as unknown as TableOutput)) continue
    const parent = transactions.get(output.transactionId)
    if (!parent || !availableStatuses.has(String(parent.status))) continue
    const txid = output.txid ?? parent.txid
    const amount = Number(output.satoshis)
    const vout = Number(output.vout)
    const outpoint = `${txid}.${vout}`
    if (typeof txid !== 'string' || txid !== parent.txid || !Number.isSafeInteger(vout) || vout < 0 ||
        typeof output.satoshis !== 'number' || !Number.isSafeInteger(amount) || amount < 0 || outputs.has(outpoint)) {
      review.consistent = false
      continue
    }
    outputs.set(outpoint, output)
    if (output.spentBy == null) review.availableSats += amount
  }
  if (!outputs.size) return review

  const rawById = new Map([...tables.provenTxReqs, ...tables.provenTxs].map(row => [row.txid, row.rawTx]))
  const verifiedSources = new Set<string>()
  const spenders = new Map<string, unknown>()
  for (const row of tables.transactions) {
    if (!availableStatuses.has(String(row.status))) continue
    try {
      const raw = row.rawTx ?? rawById.get(row.txid)
      if (typeof raw !== 'string') throw new Error()
      const tx = Transaction.fromBinaryView(Uint8Array.from(atob(raw), c => c.charCodeAt(0)))
      const txid = tx.id('hex')
      if (txid !== row.txid) throw new Error()
      tx.outputs.forEach((txOutput, index) => {
        const outpoint = `${txid}.${index}`
        const record = outputs.get(outpoint)
        if (record && record.satoshis === txOutput.satoshis) verifiedSources.add(outpoint)
      })
      for (const input of tx.inputs) {
        const outpoint = `${input.sourceTXID}.${input.sourceOutputIndex}`
        if (!outputs.has(outpoint)) continue
        if (spenders.has(outpoint)) review.consistent = false
        spenders.set(outpoint, row.transactionId)
      }
    } catch {
      // A missing or unreadable transaction might consume one of these outputs.
      review.consistent = false
    }
  }
  for (const [outpoint, output] of outputs) {
    if (!verifiedSources.has(outpoint)) review.consistent = false
    if (spenders.has(outpoint)) {
      if (spenders.get(outpoint) !== output.spentBy) review.consistent = false
    } else if (output.spentBy == null) {
      review.reconstructedSats += Number(output.satoshis)
    } else {
      // An unsigned/live request can legitimately reserve an available coin.
      const holder = transactions.get(output.spentBy)
      if (!holder || !['unsigned', 'unprocessed', 'nonfinal'].includes(String(holder.status))) review.consistent = false
    }
  }
  if (review.availableSats !== review.reconstructedSats || !Number.isSafeInteger(review.availableSats) ||
      !Number.isSafeInteger(review.reconstructedSats)) review.consistent = false
  return review
}
