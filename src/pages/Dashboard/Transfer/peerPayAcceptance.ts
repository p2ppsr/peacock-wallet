import { encodePeerPayBody, type IncomingPayment, type PeerPayClient } from '@bsv/message-box-client'
import { Transaction, type WalletInterface } from '@bsv/sdk'
import { normalizeBRC100ByteArray } from '@bsv/sdk/wallet/BRC100ByteEncoding'
import type { Wallet } from '@bsv/wallet-toolbox-client'
import { notifyWalletActivityCommitted, notifyWalletBalanceUpdated } from '../../../walletBalanceEvents'

export const PEER_PAY_ACCEPTANCE_ERROR_MESSAGE =
  'Receipt unconfirmed. Check your wallet activity before trying again. Do not ask for another payment.'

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
  storage: Pick<Wallet['storage'], 'findOutputs'>
  isCurrent: () => boolean
}
type Acceptor = Pick<PeerPayClient, 'acceptPayment'>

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
    const key = JSON.stringify([payment.messageId, payment.sender, paymentOutput(payment)])
    pending.set(key, payment)
  }
  return [...pending.values()]
}

async function readCredit({ storage, isCurrent }: Inbox, payment: IncomingPayment, point: ReturnType<typeof paymentPoint>) {
  const rows = await storage.findOutputs({
    partial: point, txStatus: ['completed', 'unproven'], noScript: true, paged: { limit: 2 }
  })
  if (!isCurrent()) throw new Error('The receiving wallet changed.')
  if (!rows.length) return undefined
  const [credit] = rows
  const { derivationPrefix, derivationSuffix } = payment.token.customInstructions
  if (rows.length !== 1 || credit.txid !== point.txid || credit.vout !== point.vout ||
      credit.satoshis !== payment.token.amount || credit.senderIdentityKey !== payment.sender ||
      credit.derivationPrefix !== derivationPrefix || credit.derivationSuffix !== derivationSuffix) {
    throw new Error('Check this payment in Activity.')
  }
  return credit
}

const receiving = new Set<string>()

/** Never substitute a new notice with the same ID or issue a second import. */
export async function receivePayment(
  client: Acceptor, payment: IncomingPayment, inbox?: Inbox
): Promise<'received' | 'already-received'> {
  const point = inbox && paymentPoint(payment.token)
  const key = point && point.txid + '.' + point.vout
  if (key && receiving.has(key)) throw new Error('This payment is being checked.')
  if (key) receiving.add(key)
  try {
    if (inbox && await readCredit(inbox, payment, point)) {
      // An ID-only acknowledgement can delete a newer payment even after
      // a fresh read. Keep the credit and leave its relay notice intact.
      return 'already-received'
    }
    try {
      assertPeerPayAcceptanceSucceeded(await client.acceptPayment(payment))
    } catch (error) {
      // A wallet may have committed before its response was lost.
      if (!inbox || !await readCredit(inbox, payment, point)) throw error
    }
    notifyWalletActivityCommitted()
    return 'received'
  } finally {
    if (key) receiving.delete(key)
    notifyWalletBalanceUpdated()
  }
}
