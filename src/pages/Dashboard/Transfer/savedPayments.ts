import { P2PKH, PublicKey, Transaction, type WalletInterface } from '@bsv/sdk'
import { allowedDeliveryHost, resolvePaymentRoute } from './paymentRoute'
import { normalizeBRC100ByteArray } from '@bsv/sdk/wallet/BRC100ByteEncoding'
import { decodePeerPayBody, encodePeerPayBody, PeerPayClient, STANDARD_PAYMENT_MESSAGEBOX, type PaymentToken } from '@bsv/message-box-client'
import { sdk, Wallet } from '@bsv/wallet-toolbox-client'
import { resolveWalletEnvironment, savedPaymentStoragePrefix, type WalletChain } from '../../../config'
import { notifyWalletBalanceUpdated } from '../../../walletBalanceEvents'

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>
export type PeerPaymentQuote = Readonly<{ recipientAmount: number; total: number; networkFee: number; storageFee: number }>
export type ActivePaymentWallet = {
  assertCurrent: () => void
  wallet: WalletInterface
  originator: string
  sender: string
  chain: WalletChain
  host: string
  link?: string
  reviewExactCost?: (quote: PeerPaymentQuote) => Promise<boolean>
}
type Funding = Pick<PeerPayClient, 'createPaymentToken'>
type Delivery = Pick<PeerPayClient, 'sendMessage'>

export class SavedPaymentError extends Error {}
export class SavedPaymentNotSent extends SavedPaymentError {
  constructor(readonly cancelled: boolean) {
    super(cancelled ? 'Payment cancelled. No payment was sent.' : 'The exact payment total could not be confirmed. No payment was sent.')
  }
}

type QuoteState = {
  review: NonNullable<ActivePaymentWallet['reviewExactCost']>
  cancelled: boolean
  abortConfirmed: boolean
  signingStarted: boolean
  shortfall?: number
}

export type SavedPayment = {
  version: 1
  id: string
  sender: string
  recipient: string
  amount: number
  chain: WalletChain
  host: string
  deliveryHost?: string
  state: 'creating' | 'pending' | 'delivered'
  body?: string
}

const identityKey = /^0[23][0-9a-f]{64}$/
const paymentId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const checkOriginal = 'Check your wallet activity and ask the recipient. Don’t pay again.'
export const unreadablePayments = `Saved payments could not be read. ${checkOriginal}`
export const uncertainPayment = `This payment may have gone through. ${checkOriginal}`
const retryDelivery = 'Retrying delivery uses the same payment. You won’t pay twice.'
export const deliveryUnknown = `Couldn’t verify delivery. ${retryDelivery}`
const duplicate = 'Message Box send failed with HTTP 400 (ERR_DUPLICATE_MESSAGE).'
const sending = new Set<string>()

const key = (payment: SavedPayment) => savedPaymentStoragePrefix(payment.sender, payment.chain) + payment.id
const label = (payment: SavedPayment) => `peacock send ${payment.id}`

function read(store: Store, name: string, sender: string, chain: WalletChain): SavedPayment {
  try {
    const payment = JSON.parse(store.getItem(name) ?? 'null') as SavedPayment | null
    if (!payment || payment.version !== 1 || payment.sender !== sender || payment.chain !== chain ||
        !paymentId.test(payment.id) || !identityKey.test(payment.recipient) ||
        (payment.deliveryHost !== undefined && !allowedDeliveryHost(payment.deliveryHost, chain)) ||
        payment.host !== resolveWalletEnvironment(chain).messageBoxHost || key(payment) !== name ||
        !Number.isSafeInteger(payment.amount) || payment.amount <= 0 ||
        !['creating', 'pending', 'delivered'].includes(payment.state) ||
        (payment.state === 'pending' ? typeof payment.body !== 'string' : payment.body !== undefined)) {
      throw new SavedPaymentError(unreadablePayments)
    }
    return payment
  } catch {
    throw new SavedPaymentError(unreadablePayments)
  }
}

export function listSavedPayments(store: Store, sender: string, chain: WalletChain): SavedPayment[] {
  if (!identityKey.test(sender)) return []
  const scope = savedPaymentStoragePrefix(sender, chain)
  const results: SavedPayment[] = []
  for (let i = 0; i < store.length; i++) {
    const name = store.key(i)
    if (name?.startsWith(scope)) results.push(read(store, name, sender, chain))
  }
  return results.filter(payment => payment.state !== 'delivered')
}

function save(store: Store, payment: SavedPayment): void {
  store.setItem(key(payment), JSON.stringify(payment))
}

async function requireWallet(active: ActivePaymentWallet, checkScope = true): Promise<void> {
  if (checkScope) active.assertCurrent()
  const { publicKey } = await active.wallet.getPublicKey({ identityKey: true }, active.originator)
  const { network } = await active.wallet.getNetwork({}, active.originator)
  if (checkScope) active.assertCurrent()
  if (publicKey.toLowerCase() !== active.sender || network !== (active.chain === 'main' ? 'mainnet' : 'testnet') ||
      active.host !== resolveWalletEnvironment(active.chain).messageBoxHost) {
    throw new SavedPaymentError('The sending wallet or network changed. Open the original wallet to continue.')
  }
}

async function verifyToken(active: ActivePaymentWallet, payment: SavedPayment, token: PaymentToken): Promise<void> {
  const beef = normalizeBRC100ByteArray(token.transaction)
  const { derivationPrefix, derivationSuffix } = token.customInstructions
  if (!beef?.length || token.amount !== payment.amount ||
      typeof derivationPrefix !== 'string' || typeof derivationSuffix !== 'string') throw new SavedPaymentError(uncertainPayment)
  const { publicKey } = await active.wallet.getPublicKey({
    protocolID: [2, '3241645161d8'],
    keyID: `${derivationPrefix} ${derivationSuffix}`,
    counterparty: payment.recipient
  }, active.originator)
  const lockingScript = new P2PKH().lock(PublicKey.fromString(publicKey).toAddress()).toHex()
  const outputs = Transaction.fromAtomicBEEF(beef).outputs
  const matches = outputs.filter(output =>
    output.satoshis === payment.amount && output.lockingScript.toHex() === lockingScript)
  const index = token.outputIndex ?? 0
  if (!Number.isSafeInteger(index) || matches.length !== 1 || matches[0] !== outputs[index]) throw new SavedPaymentError(uncertainPayment)
}

function inspectPlan(wallet: Wallet, reference: string, unsigned: Transaction, recipientAmount: number) {
  const plan = Object.prototype.hasOwnProperty.call(wallet.pendingSignActions, reference) ? wallet.pendingSignActions[reference] : undefined
  if (!plan || plan.reference !== reference || plan.tx.toHex() !== unsigned.toHex()) {
    throw new SavedPaymentError('The exact pending payment is unavailable.')
  }
  const networkFee = unsigned.getFee()
  const serviceOutputs = plan.dcr.outputs.filter(output => output.providedBy === 'storage' &&
    (output.purpose === 'service-charge' || output.purpose === 'storage-commission'))
  const storageFee = serviceOutputs[0]?.satoshis ?? 0
  if (serviceOutputs.length > 1 || serviceOutputs.some(output => unsigned.outputs[output.vout]?.satoshis !== output.satoshis) ||
      ![recipientAmount, networkFee, storageFee, plan.amount].every(value => Number.isSafeInteger(value) && value >= 0) ||
      plan.amount !== recipientAmount + networkFee + storageFee) {
    throw new SavedPaymentError('The pending payment totals could not be reconciled.')
  }
  return { plan, quote: Object.freeze({ recipientAmount, total: plan.amount, networkFee, storageFee }) }
}

function client(active: ActivePaymentWallet, funding?: SavedPayment, quoteState?: QuoteState): PeerPayClient {
  const blocked = async () => { throw new SavedPaymentError('Retrying delivery cannot create another payment.') }
  let created = false
  let reference: string | undefined
  let unsigned: Transaction | undefined
  let signing = false
  const walletClient = new Proxy(active.wallet, {
    get(target, property) {
      if (!funding && ['createAction', 'signAction', 'internalizeAction', 'abortAction'].includes(String(property))) return blocked
      if (funding && property === 'createAction') {
        return async (...[args, originator]: Parameters<WalletInterface['createAction']>) => {
          await requireWallet(active)
          if (created || (quoteState && (args.options?.signAndProcess !== false ||
              args.outputs?.length !== 1 || args.outputs[0].satoshis !== funding.amount))) throw new SavedPaymentError(uncertainPayment)
          created = true
          let result: Awaited<ReturnType<WalletInterface['createAction']>>
          try {
            result = await target.createAction({ ...args, labels: [...(args.labels ?? []), label(funding)] }, originator)
          } catch (error) {
            // Only a definitive refusal of this unsigned proposal can release
            // the saved intent. Never infer refusal from text or a later error.
            if (quoteState && error instanceof sdk.WERR_INSUFFICIENT_FUNDS &&
                Number.isSafeInteger(error.moreSatoshisNeeded) && error.moreSatoshisNeeded > 0 &&
                !['reference', 'txid', 'tx', 'signableTransaction'].some(field => field in error)) {
              quoteState.shortfall = error.moreSatoshisNeeded
            }
            throw error
          }
          reference = result.signableTransaction?.reference
          if (quoteState && result.signableTransaction) {
            try { unsigned = Transaction.fromAtomicBEEF(result.signableTransaction.tx) } catch { /* validated by the SDK */ }
          }
          return result
        }
      }
      if (funding && property === 'signAction') {
        return async (...[args, originator]: Parameters<WalletInterface['signAction']>) => {
          await requireWallet(active)
          if (!reference || args.reference !== reference || signing) throw new SavedPaymentError(uncertainPayment)
          signing = true
          if (quoteState) {
            if (!(target instanceof Wallet) || !unsigned) throw new SavedPaymentError('The exact pending payment is unavailable.')
            const previous = inspectPlan(target, reference, unsigned, funding.amount)
            if (!(await quoteState.review(previous.quote))) {
              quoteState.cancelled = true
              throw new SavedPaymentError('Payment review ended before approval.')
            }
            await requireWallet(active)
            const current = inspectPlan(target, reference, unsigned, funding.amount)
            if (current.plan !== previous.plan || current.quote.total !== previous.quote.total ||
                current.quote.networkFee !== previous.quote.networkFee || current.quote.storageFee !== previous.quote.storageFee) {
              throw new SavedPaymentError('The reviewed payment changed before signing.')
            }
            quoteState.signingStarted = true
          }
          return await target.signAction(args, originator)
        }
      }
      if (funding && property === 'abortAction') {
        return async (...[args, originator]: Parameters<WalletInterface['abortAction']>) => {
          if (!reference || args.reference !== reference) throw new SavedPaymentError(uncertainPayment)
          await requireWallet(active, !quoteState || quoteState.signingStarted)
          const result = await target.abortAction(args, originator)
          if (quoteState) quoteState.abortConfirmed = result.aborted === true
          return result
        }
      }
      const value = Reflect.get(target, property)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
  const { messageBoxHost, networkPreset } = resolveWalletEnvironment(active.chain)
  return new PeerPayClient({ walletClient, messageBoxHost, networkPreset, originator: active.originator })
}

export async function deliverSavedPayment(active: ActivePaymentWallet, store: Store, payment: SavedPayment, relay?: Delivery): Promise<void> {
  const name = key(payment)
  if (payment.sender !== active.sender || payment.chain !== active.chain || payment.host !== active.host) {
    throw new SavedPaymentError('Open the sending wallet and network to retry delivery.')
  }
  if (sending.has(name)) throw new SavedPaymentError('Delivery is already running.')
  sending.add(name)
  try {
    await requireWallet(active)
    const current = read(store, name, active.sender, active.chain)
    if (current.state === 'delivered') return
    if (current.state !== 'pending' || current.body == null || JSON.stringify(current) !== JSON.stringify(payment)) {
      throw new SavedPaymentError('Review the saved payment again before retrying.')
    }
    try { await verifyToken(active, current, decodePeerPayBody(current.body)) }
    catch { throw new SavedPaymentError(`The saved payment could not be verified. ${checkOriginal}`) }
    await requireWallet(active)
    try {
      await (relay ?? client(active)).sendMessage({
        recipient: current.recipient, messageBox: STANDARD_PAYMENT_MESSAGEBOX, body: current.body
      }, current.deliveryHost ?? current.host)
    } catch (error) {
      // The authenticated relay response identifies the same recipient and deterministic message.
      if (!(error instanceof Error) || error.message !== duplicate) {
        throw new SavedPaymentError(deliveryUnknown)
      }
    }
    save(store, { ...current, state: 'delivered', body: undefined })
  } finally {
    sending.delete(name)
  }
}

export async function sendSavedPayment(
  active: ActivePaymentWallet, store: Store, recipient: string, amount: number, id: string, funding?: Funding, relay?: Delivery
): Promise<void> {
  if (!identityKey.test(recipient) || !identityKey.test(active.sender) || !paymentId.test(id) ||
      !Number.isSafeInteger(amount) || amount <= 0) throw new SavedPaymentError('Enter a full recipient identity key and a positive amount.')
  if (active.reviewExactCost && (funding || !(active.wallet instanceof Wallet))) {
    throw new SavedPaymentError('The built-in wallet is required for an exact payment review.')
  }
  await requireWallet(active)
  let deliveryHost: string
  try {
    deliveryHost = await resolvePaymentRoute(client(active), recipient, active.chain, amount, active.link)
  } catch {
    throw new SavedPaymentError(active.link
      ? 'No payment was created. Check the recipient, network and amount on the payment link.'
      : 'No payment was created. Ask the recipient for a payment link and paste it in Recipient.')
  }
  await requireWallet(active)
  const payment: SavedPayment = { version: 1, id, sender: active.sender, recipient, amount, chain: active.chain, host: active.host, deliveryHost, state: 'creating' }
  if (store.getItem(key(payment)) || listSavedPayments(store, active.sender, active.chain)
    .some(previous => previous.recipient === recipient && previous.amount === amount)) {
    throw new SavedPaymentError('This payment is already saved. Open Saved payments instead of paying again.')
  }
  // A crash or a lost creation response leaves a visible intent instead of a blank send form.
  try { save(store, payment) }
  catch { throw new SavedPaymentError('This device couldn’t save the payment. The wallet did not start a transaction.') }
  let pending: SavedPayment
  const quoteState: QuoteState | undefined = active.reviewExactCost ? { review: active.reviewExactCost, cancelled: false, abortConfirmed: false, signingStarted: false } : undefined
  try {
    const token = await (funding ?? client(active, payment, quoteState)).createPaymentToken({ recipient, amount })
    // Once funding responds, retain its exact token before another wallet call can fail.
    pending = { ...payment, state: 'pending', body: encodePeerPayBody(token) }
    save(store, pending)
  } catch {
    if ((quoteState?.abortConfirmed || quoteState?.shortfall) && !quoteState.signingStarted && store.getItem(key(payment)) === JSON.stringify(payment)) {
      try { store.removeItem(key(payment)) }
      catch { throw new SavedPaymentError('No payment was sent. This transfer could not be removed from saved transfers.') }
      if (quoteState.shortfall) {
        const unit = `${active.chain === 'ttn' ? 'test ' : ''}sat${quoteState.shortfall === 1 ? '' : 's'}`
        throw new SavedPaymentError(`Nothing was sent. Add at least ${quoteState.shortfall.toLocaleString()} ${unit} or lower the amount, then review again.`)
      }
      throw new SavedPaymentNotSent(quoteState.cancelled)
    }
    throw new SavedPaymentError(uncertainPayment)
  } finally {
    notifyWalletBalanceUpdated()
  }
  await deliverSavedPayment(active, store, pending, relay)
}

export async function checkSavedPayment(active: ActivePaymentWallet, store: Store, payment: SavedPayment): Promise<string> {
  await requireWallet(active)
  if (payment.sender !== active.sender || payment.chain !== active.chain || payment.host !== active.host ||
      JSON.stringify(read(store, key(payment), active.sender, active.chain)) !== JSON.stringify(payment)) {
    throw new SavedPaymentError('Open the original sending wallet to check this payment.')
  }
  const match = label(payment)
  const history = await active.wallet.listActions({ labels: [match], labelQueryMode: 'all', includeLabels: true, limit: 2 }, active.originator)
  await requireWallet(active)
  if (history.totalActions === 1 && history.actions.length === 1 && history.actions[0].isOutgoing &&
      history.actions[0].labels?.includes(match)) {
    return payment.state === 'pending'
      ? `Wallet record found. ${retryDelivery}`
      : 'Wallet record found. Ask the recipient if they received it. Don’t pay again.'
  }
  return `Couldn’t match a wallet record. ${checkOriginal}`
}
