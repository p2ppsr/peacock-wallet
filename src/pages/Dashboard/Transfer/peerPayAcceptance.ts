import { encodePeerPayBody, type IncomingPayment, type PeerPayClient } from '@bsv/message-box-client'
import { Transaction, type WalletInterface } from '@bsv/sdk'
import { normalizeBRC100ByteArray } from '@bsv/sdk/wallet/BRC100ByteEncoding'
import type { Wallet } from '@bsv/wallet-toolbox-client'
import { notifyWalletActivityCommitted, notifyWalletBalanceUpdated } from '../../../walletBalanceEvents'

export const PEER_PAY_ACCEPTANCE_ERROR_MESSAGE =
  'Couldn’t confirm receipt. Check your wallet activity. Don’t ask for another payment.'

export class PaymentReceiptUncertain extends Error {
  constructor() { super('The receiving wallet changed. Check the original wallet activity before trying again.'); this.name = 'PaymentReceiptUncertain' }
}

export class PaymentNotImported extends Error {
  constructor(message = 'This payment needs another review. Refresh your inbox to check it again.') {
    super(message)
    this.name = 'PaymentNotImported'
  }
}

export const assertPeerPayAcceptanceSucceeded = (result: unknown): void => {
  if (typeof result === 'string') throw new Error(result || 'PeerPay did not accept the payment')
  if ((result as { paymentResult?: { accepted?: boolean } } | null)?.paymentResult?.accepted !== true) {
    throw new Error('PeerPay did not confirm that the payment was accepted')
  }
}

/** The inbox can import a payment. A transport fee challenge must never
 * create an outgoing payment on the user's behalf. */
export function receiveOnlyWallet(wallet: WalletInterface): WalletInterface {
  return new Proxy(wallet, {
    get(target, key) {
      if (key === 'createAction' || key === 'signAction' || key === 'abortAction') {
        return async () => { throw new Error('Checking the inbox cannot spend money.') }
      }
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
}

export function sameNotice(a: IncomingPayment, b: IncomingPayment): boolean {
  return a.messageId === b.messageId && a.sender === b.sender &&
    encodePeerPayBody(a.token) === encodePeerPayBody(b.token)
}

type Inbox = {
  storage: Pick<Wallet['storage'], 'findOutputs' | 'getAuth'>
  isCurrent: () => boolean
}
type Acceptor = Pick<PeerPayClient, 'acceptPayment'> & {
  acceptReviewedPayment?: (payment: IncomingPayment, selection: () => Promise<void>) => ReturnType<PeerPayClient['acceptPayment']>
}

// Use the wallet's actual outpoint, including spent credits. Message IDs
// differ across deliveries and one transaction can pay several recipients.
function paymentPoint({ transaction, outputIndex = 0, amount }: IncomingPayment['token']) {
  const bytes = normalizeBRC100ByteArray(transaction)
  if (!bytes?.length || !Number.isSafeInteger(amount) || amount <= 0 ||
      !Number.isSafeInteger(outputIndex) || outputIndex < 0) throw new Error('Invalid payment output.')
  const tx = Transaction.fromAtomicBEEF(bytes)
  if (tx.outputs[outputIndex]?.satoshis !== amount) throw new Error('Payment amount changed.')
  return { txid: tx.id('hex'), vout: outputIndex }
}

// A relay ID can be reused. Keep a second transfer visible and avoid
// re-offering an already received output under a new ID or proof.
export function paymentOutput(payment: IncomingPayment): string | undefined {
  try {
    const { txid, vout } = paymentPoint(payment.token)
    return txid + '.' + vout
  } catch {
    return undefined
  }
}

export function mergeNotices(list: IncomingPayment[], arrivals: IncomingPayment[]) {
  const pending = new Map<string, IncomingPayment>()
  for (const payment of [...list, ...arrivals]) {
    const { derivationPrefix, derivationSuffix } = payment.token.customInstructions ?? {}
    const key = JSON.stringify([payment.messageId, payment.sender, paymentOutput(payment), derivationPrefix, derivationSuffix])
    pending.set(key, payment)
  }
  return [...pending.values()]
}

async function readCredit({ storage, isCurrent }: Inbox, payment: IncomingPayment, point: ReturnType<typeof paymentPoint>, ownerId?: number) {
  const owner = (await storage.getAuth(true)).userId
  if (!Number.isSafeInteger(owner) || owner < 1 || (ownerId !== undefined && owner !== ownerId) || !isCurrent()) {
    throw new Error('The receiving wallet changed.')
  }
  const { derivationPrefix, derivationSuffix } = payment.token.customInstructions
  if (!payment.sender || !derivationPrefix || !derivationSuffix) throw new Error('Missing payment details.')
  const rows = await storage.findOutputs({
    partial: { ...point, userId: owner }, txStatus: ['completed', 'unproven'], noScript: true, paged: { limit: 2 }
  })
  const currentOwner = (await storage.getAuth(true)).userId
  if (currentOwner !== owner || !isCurrent()) throw new Error('The receiving wallet changed.')
  if (!rows.length) return undefined
  const [credit] = rows
  if (rows.length !== 1 || credit.userId !== owner || credit.txid !== point.txid || credit.vout !== point.vout ||
      credit.satoshis !== payment.token.amount || credit.senderIdentityKey !== payment.sender ||
      credit.derivationPrefix !== derivationPrefix || credit.derivationSuffix !== derivationSuffix) {
    throw new Error('Check this payment in Activity.')
  }
  return credit
}

export type InboxReview = Record<'pending' | 'credited' | 'uncertain', IncomingPayment[]>

// Check the active storage before rendering an Accept button, including
// after restart and on live redelivery. Never import or clear notices here.
export async function reviewIncomingPayments(
  payments: IncomingPayment[],
  inbox: Inbox,
): Promise<InboxReview> {
  const result: InboxReview = { pending: [], credited: [], uncertain: [] }
  if (!payments.length) return result
  let ownerId: number
  try {
    ownerId = (await inbox.storage.getAuth(true)).userId
    if (!ownerId || !inbox.isCurrent()) return { ...result, uncertain: payments }
  } catch {
    return { ...result, uncertain: payments }
  }

  // Match the inbox limit. Bound concurrency for remote storage and leave
  // any excess notices visible as unchecked instead of offering acceptance.
  const limit = Math.min(1000, payments.length)
  for (let offset = 0; offset < limit; offset += 4) {
    if (!inbox.isCurrent()) return { pending: [], credited: [], uncertain: payments }
    const group = payments.slice(offset, Math.min(offset + 4, limit))
    const states = await Promise.all(group.map(async (payment): Promise<keyof InboxReview> => {
      try {
        const credit = await readCredit(inbox, payment, paymentPoint(payment.token), ownerId)
        if (!credit) return 'pending'
        return credit.userId === ownerId ? 'credited' : 'uncertain'
      } catch {
        return 'uncertain'
      }
    }))
    states.forEach((state, index) => result[state].push(group[index]))
  }
  result.uncertain.push(...payments.slice(limit))
  return inbox.isCurrent() ? result : { pending: [], credited: [], uncertain: payments }
}

const receiving = new Set<string>()

/** Never substitute a new notice with the same ID or issue a second import. */
export async function receivePayment(
  client: Acceptor, payment: IncomingPayment, inbox?: Inbox
): Promise<'received' | 'already-received'> {
  const point = (() => {
    try { return inbox && paymentPoint(payment.token) }
    catch (error) { throw new PaymentNotImported(error instanceof Error ? error.message : undefined) }
  })()
  const key = point && point.txid + '.' + point.vout
  if (key && receiving.has(key)) throw new Error('This payment is being checked.')
  if (key) receiving.add(key)
  try {
    let ownerId: number | undefined
    try {
      ownerId = inbox && (await inbox.storage.getAuth(true)).userId
      if (inbox && (!Number.isSafeInteger(ownerId) || ownerId! < 1 || !inbox.isCurrent())) throw new Error('The receiving wallet changed.')
      if (inbox && await readCredit(inbox, payment, point, ownerId)) {
        // An ID-only acknowledgement can delete a newer payment even after
        // a fresh read. Keep the credit and leave its relay notice intact.
        return 'already-received'
      }
    } catch (error) {
      // Acceptance has not been invoked, so this attempt cannot have
      // imported anything. Keep genuine post-write uncertainty separate.
      throw new PaymentNotImported(error instanceof Error ? error.message : undefined)
    }
    try {
      const checkSelection = async () => {
        if (!inbox) return
        const owner = (await inbox.storage.getAuth(true)).userId
        if (owner !== ownerId || !inbox.isCurrent()) throw new Error('The receiving wallet changed.')
      }
      const result = inbox && client.acceptReviewedPayment
        ? await client.acceptReviewedPayment(payment, checkSelection)
        : await client.acceptPayment(payment)
      assertPeerPayAcceptanceSucceeded(result)
      if (inbox && !await readCredit(inbox, payment, point, ownerId)) throw new Error('Check this payment in Activity.')
    } catch (error) {
      if (error instanceof PaymentNotImported || error instanceof PaymentReceiptUncertain) throw error
      // A wallet may have committed before its response was lost.
      if (!inbox || !await readCredit(inbox, payment, point, ownerId)) throw error
    }
    notifyWalletActivityCommitted()
    return 'received'
  } finally {
    if (key) receiving.delete(key)
    notifyWalletBalanceUpdated()
  }
}
