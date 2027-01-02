import 'fake-indexeddb/auto'
import { deleteDB } from 'idb'
import { WalletStorageIdb } from '../../../walletStorageIdb'
import { WalletBackupStorageManager } from '../../../walletStorageConnections'
import { allowedDeliveryHost, BSV_DESKTOP_INBOX, parseReceivingLink, receivingLink, resolvePaymentRoute } from './paymentRoute'
import { Beef, KeyDeriver, LockingScript, P2PKH, PrivateKey, Transaction, UnlockingScript, type WalletInterface } from '@bsv/sdk'
import { MessageBoxClient, PeerPayClient } from '@bsv/message-box-client'
import { sdk, StorageClient, Wallet, type TableProvenTxReq } from '@bsv/wallet-toolbox-client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isSavedPaymentStorageKey, prepareWalletEnvironmentSwitch, resolveWalletEnvironment } from '../../../config'
import { checkSavedPayment, deliverSavedPayment, listSavedPayments, SavedPaymentNotSent, sendSavedPayment, type ActivePaymentWallet } from './savedPayments'

const id = '11111111-0000-4000-8000-000000000000'
const second = '22222222-0000-4000-8000-000000000000'
const owner = PrivateKey.fromHex('01').toPublicKey()
const recipient = PrivateKey.fromHex('02').toPublicKey().toString()
const amount = 25
const host = resolveWalletEnvironment('ttn').messageBoxHost

function fixture() {
  const source = new Transaction()
  source.addOutput({ lockingScript: LockingScript.fromHex('51'), satoshis: 50 })
  const transaction = new Transaction()
  transaction.addInput({ sourceTransaction: source, sourceOutputIndex: 0, unlockingScript: new UnlockingScript([]) })
  transaction.addOutput({ satoshis: amount, lockingScript: new P2PKH().lock(owner.toAddress()) })
  const token = { amount, transaction: transaction.toAtomicBEEF(), customInstructions: { derivationPrefix: 'cHJlZml4', derivationSuffix: 'c3VmZml4' } }
  const values = new Map<string, string>()
  const store = {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => { values.set(name, value) },
    removeItem: (name: string) => { values.delete(name) },
    key: (index: number) => [...values.keys()][index] ?? null,
    get length() { return values.size },
  }
  const wallet = {
    getPublicKey: vi.fn(async () => ({ publicKey: owner.toString() })),
    getNetwork: vi.fn(async () => ({ network: 'testnet' })),
    listActions: vi.fn<WalletInterface['listActions']>(async () => ({
      totalActions: 1, actions: [{ isOutgoing: true, labels: [`peacock send ${id}`], txid: 'ab'.repeat(32), satoshis: -25, status: 'unproven', description: 'PeerPay payment', version: 1, lockTime: 0 }]
    })),
    createHmac: vi.fn(async () => ({ hmac: Array<number>(32).fill(0) })),
    createAction: vi.fn(),
    signAction: vi.fn()
  }
  const active: ActivePaymentWallet = { wallet: wallet as unknown as WalletInterface, sender: owner.toString(), chain: 'ttn', host, originator: 'wallet.internal', assertCurrent: vi.fn() }
  return { active, wallet, token, store, values, funding: { createPaymentToken: vi.fn(async () => token) }, relay: { sendMessage: vi.fn() } }
}

afterEach(() => vi.restoreAllMocks())

function quoteFixture(commissionPurpose = 'service-charge') {
  const base = fixture()
  const reference = 'cGVhY29jaw=='
  const pendingSignActions: Wallet['pendingSignActions'] = {}
  const abortAction = vi.fn(async () => ({ aborted: true }))
  Object.setPrototypeOf(base.wallet, Wallet.prototype)
  Object.assign(base.wallet, { pendingSignActions, abortAction })
  base.wallet.createAction.mockImplementation(async args => {
    const tx = Transaction.fromAtomicBEEF(base.token.transaction)
    tx.outputs[0].lockingScript = LockingScript.fromHex(args.outputs[0].lockingScript)
    tx.addOutput({ satoshis: 10, lockingScript: LockingScript.fromHex('51') })
    tx.addOutput({ satoshis: 14, lockingScript: LockingScript.fromHex('51'), change: true })
    pendingSignActions[reference] = { reference, tx, amount: 36,
      dcr: { outputs: [{ vout: 1, providedBy: 'storage', purpose: commissionPurpose, satoshis: 10 }] }
    } as Wallet['pendingSignActions'][string]
    return { signableTransaction: { reference, tx: tx.toAtomicBEEF() } }
  })
  base.wallet.signAction.mockImplementation(async () => ({ tx: pendingSignActions[reference].tx.toAtomicBEEF() }))
  const review = vi.fn<NonNullable<ActivePaymentWallet['reviewExactCost']>>(async () => true)
  const run = () => sendSavedPayment({ ...base.active, reviewExactCost: review }, base.store, recipient, amount, id, undefined, base.relay)
  return { ...base, reference, pendingSignActions, abortAction, review, run }
}

function recoveryRequest(tx: Transaction): TableProvenTxReq {
  const inputBeef = Beef.fromBinary(tx.toBEEF())
  inputBeef.removeExistingTxid(tx.id('hex'))
  return { created_at: new Date(), updated_at: new Date(), provenTxReqId: 1, status: 'unmined',
    attempts: 1, notified: false, txid: tx.id('hex'), history: '{}', notify: '{}',
    rawTx: tx.toBinary(), inputBEEF: inputBeef.toBinary() }
}

// Exercise the published remote contract, including the manager's deliberate
// rejection of provider-only access. Only the RPC transport is replaced.
async function remoteRecovery(active: ActivePaymentWallet, requests: TableProvenTxReq[]) {
  const storageIdentityKey = PrivateKey.fromHex('03').toPublicKey().toString()
  const remote = new StorageClient(active.wallet, 'https://wallet-storage.invalid')
  const rpc = vi.spyOn(remote as unknown as { rpcCall: (method: string, params: unknown[]) => Promise<unknown> }, 'rpcCall')
    .mockImplementation(async (method, params) => {
      if (method === 'makeAvailable') return { storageIdentityKey, storageName: 'TTN fixture', chain: 'test', dbtype: 'SQLite',
        maxOutputScript: 10000, created_at: new Date(), updated_at: new Date() }
      if (method === 'findOrInsertUser') {
        expect(params).toEqual([active.sender])
        return { user: { userId: 1, identityKey: active.sender, activeStorage: storageIdentityKey,
          created_at: new Date(), updated_at: new Date() }, isNew: false }
      }
      if (method === 'getCapabilities') return {}
      if (method === 'findProvenTxReqs') return requests
      throw new Error(`Unexpected recovery RPC: ${method}`)
    })
  const storage = new WalletBackupStorageManager(active.sender)
  await storage.addWalletStorageProvider(remote)
  Object.assign(active.wallet, { storage })
  return { storage, remote, rpc }
}

describe('saved PeerPay transfers', () => {
  it('reports a shortage from an empty Toolbox wallet without blocking the next manual review', async () => {
    const { store, active, relay } = fixture()
    const local = new WalletStorageIdb({ chain: 'test', feeModel: { model: 'sat/kb', value: 1 }, commissionSatoshis: 0 })
    local.dbName = crypto.randomUUID()
    try {
      await local.migrate('Fixture', '1'.repeat(64))
      const storage = new WalletBackupStorageManager(active.sender)
      const wallet = new Wallet({
        chain: 'test', keyDeriver: new KeyDeriver(PrivateKey.fromHex('01')), storage,
        services: { getHeight: async () => 10 } as sdk.WalletServices
      })
      await storage.addWalletStorageProvider(local)
      const reviewExactCost = vi.fn()
      const sign = vi.spyOn(wallet, 'signAction')
      const send = () => sendSavedPayment({ ...active, wallet, reviewExactCost }, store, recipient, amount, id, undefined, relay)
      await expect(send()).rejects.toThrow(/Nothing was sent.*test sats.*review/i)
      expect(listSavedPayments(store, active.sender, active.chain)).toEqual([])
      expect(reviewExactCost).not.toHaveBeenCalled()
      expect(sign).not.toHaveBeenCalled()
      expect(relay.sendMessage).not.toHaveBeenCalled()
    } finally {
      await local.destroy()
      await deleteDB(local.dbName)
    }
  })

  it('allows a fresh review after the built-in wallet rejects an unfunded proposal before signing', async () => {
    const { run, review, wallet, relay, active, store } = quoteFixture()
    wallet.createAction.mockRejectedValueOnce(new sdk.WERR_INSUFFICIENT_FUNDS(36, 11))
    await expect(run()).rejects.toThrow(/Nothing was sent.*11 test sats.*review/i)
    expect(review).not.toHaveBeenCalled()
    expect(wallet.signAction).not.toHaveBeenCalled()
    expect(relay.sendMessage).not.toHaveBeenCalled()
    expect(listSavedPayments(store, active.sender, active.chain)).toEqual([])
    await run()
    expect(review).toHaveBeenCalledOnce()
    expect(wallet.signAction).toHaveBeenCalledOnce()
    expect(relay.sendMessage).toHaveBeenCalledOnce()
  })

  it.each([
    ['createAction', new Error('Insufficient funds')],
    ['createAction', Object.assign(new sdk.WERR_INSUFFICIENT_FUNDS(36, 11), { reference: 'cGVhY29jaw==' })],
    ['createAction', Object.assign(new sdk.WERR_INSUFFICIENT_FUNDS(36, 11), { sendWithResults: [] })],
    ['createAction', Object.assign(new sdk.WERR_INSUFFICIENT_FUNDS(36, 11), { walletInterrupted: true })],
    ['createAction', Object.assign(new sdk.WERR_INSUFFICIENT_FUNDS(36, 11), { permissionDenied: true })],
    ['signAction', new sdk.WERR_INSUFFICIENT_FUNDS(36, 11)]
  ] as const)('keeps an ambiguous %s refusal reserved and never tries again automatically', async (method, error) => {
    const { run, wallet, relay, active, store } = quoteFixture()
    wallet[method].mockRejectedValueOnce(error)
    await expect(run()).rejects.toThrow(/Don’t pay again/)
    await expect(run()).rejects.toThrow(/already saved/)
    expect(listSavedPayments(store, active.sender, active.chain)[0].state).toBe('creating')
    expect(wallet.createAction).toHaveBeenCalledOnce()
    expect(relay.sendMessage).not.toHaveBeenCalled()
  })

  it.each(['service-charge', 'storage-commission'])('reviews %s before signing the labelled action and delivers one token', async purpose => {
    const { run, review, wallet, relay, reference } = quoteFixture(purpose)
    let approve: (value: boolean) => void
    review.mockImplementation(() => new Promise(resolve => { approve = resolve }))
    const send = run()
    await vi.waitFor(() => expect(review).toHaveBeenCalledExactlyOnceWith({ recipientAmount: 25, total: 36, networkFee: 1, storageFee: 10 }))
    expect(wallet.signAction).not.toHaveBeenCalled()
    expect(wallet.createAction).toHaveBeenCalledWith(expect.objectContaining({ labels: ['peerpay', `peacock send ${id}`] }), 'wallet.internal')
    approve(true)
    await send
    expect(wallet.signAction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reference }), 'wallet.internal')
    expect(relay.sendMessage).toHaveBeenCalledOnce()
  })

  it('releases only its pending reference and clears the original saved intent on cancel', async () => {
    const { run, review, wallet, relay, abortAction, active, store, reference } = quoteFixture()
    review.mockResolvedValueOnce(false)
    await expect(run()).rejects.toMatchObject({ cancelled: true })
    expect(wallet.signAction).not.toHaveBeenCalled()
    expect(relay.sendMessage).not.toHaveBeenCalled()
    expect(abortAction).toHaveBeenCalledExactlyOnceWith({ reference }, 'wallet.internal')
    expect(listSavedPayments(store, active.sender, active.chain)).toEqual([])
  })

  it('keeps an unknown release in the journal and sends nothing', async () => {
    const { run, review, wallet, relay, abortAction, active, store } = quoteFixture()
    review.mockResolvedValueOnce(false)
    abortAction.mockResolvedValueOnce({ aborted: false })
    await expect(run()).rejects.not.toBeInstanceOf(SavedPaymentNotSent)
    expect(wallet.signAction).not.toHaveBeenCalled()
    expect(relay.sendMessage).not.toHaveBeenCalled()
    expect(listSavedPayments(store, active.sender, active.chain)[0].state).toBe('creating')
  })

  it('declines a changed plan before signing', async () => {
    const { run, review, wallet, abortAction, pendingSignActions, reference } = quoteFixture()
    review.mockImplementationOnce(async () => {
      pendingSignActions[reference].amount += 1
      return true
    })
    await expect(run()).rejects.toMatchObject({ cancelled: false })
    expect(wallet.signAction).not.toHaveBeenCalled()
    expect(abortAction).toHaveBeenCalledOnce()
  })

  it('runs the installed PeerPay token builder with one labelled action and its matching signature', async () => {
    const { active, store, relay, token, wallet } = fixture()
    const reference = 'cGVhY29jaw=='
    wallet.createAction.mockResolvedValueOnce({ signableTransaction: { tx: token.transaction, reference } })
    wallet.signAction.mockResolvedValueOnce({ tx: token.transaction })
    await sendSavedPayment(active, store, recipient, amount, id, undefined, relay)
    expect(wallet.createAction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      labels: ['peerpay', `peacock send ${id}`],
      outputs: [expect.objectContaining({ satoshis: amount })]
    }), active.originator)
    expect(wallet.signAction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reference }), active.originator)
    expect(relay.sendMessage).toHaveBeenCalledOnce()
    expect(listSavedPayments(store, active.sender, active.chain)).toEqual([])
  })

  it('persists the intent and exact token before transmission, then retries only that token after reopening', async () => {
    const { active, store, relay, funding, token } = fixture()
    funding.createPaymentToken.mockImplementationOnce(async () => {
      expect(listSavedPayments(store, active.sender, active.chain)[0].state).toBe('creating')
      return token
    })
    relay.sendMessage.mockImplementationOnce(async () => {
      expect(listSavedPayments(store, active.sender, active.chain)[0].state).toBe('pending')
      throw new Error('Acknowledgement lost')
    })
    await expect(sendSavedPayment(active, store, recipient, amount, id, funding, relay)).rejects.toThrow('You won’t pay twice')
    const [pending] = listSavedPayments(store, active.sender, active.chain)
    await expect(checkSavedPayment(active, store, pending)).resolves.toMatch(/Wallet record found.*You won’t pay twice/)
    await expect(sendSavedPayment(active, store, recipient, amount, second, funding, relay)).rejects.toThrow('already saved')
    relay.sendMessage.mockRejectedValueOnce(new Error('Message Box send failed with HTTP 400 (ERR_DUPLICATE_MESSAGE).'))
    await deliverSavedPayment(active, store, pending, relay)
    expect(funding.createPaymentToken).toHaveBeenCalledTimes(1)
    expect(relay.sendMessage).toHaveBeenCalledTimes(2)
    expect(JSON.parse(relay.sendMessage.mock.calls[0][0].body)).toMatchObject({ ...token.customInstructions, customInstructions: token.customInstructions })
    expect(relay.sendMessage.mock.calls[0]).toEqual(relay.sendMessage.mock.calls[1])
    expect(relay.sendMessage.mock.calls[0][1]).toBe(host)
    expect(listSavedPayments(store, active.sender, active.chain)).toEqual([])
  })

  it('retains the exact original when only saving its signed token fails, then retries without signing again', async () => {
    const { active, store, relay, funding, token, wallet } = fixture()
    const persist = store.setItem
    store.setItem = (name, value) => {
      if (JSON.parse(value).state === 'pending') throw new Error('quota exceeded after signing')
      persist(name, value)
    }
    await expect(sendSavedPayment(active, store, recipient, amount, id, funding, relay)).rejects.toThrow(/signed.*Free some space/)
    const [saved] = listSavedPayments(store, active.sender, active.chain)
    expect(saved).toMatchObject({ state: 'pending' })
    expect(relay.sendMessage).not.toHaveBeenCalled()
    await expect(deliverSavedPayment(active, store, saved, relay)).rejects.toThrow(/Keep this wallet open/)
    store.setItem = persist
    await deliverSavedPayment(active, store, saved, relay)
    expect(funding.createPaymentToken).toHaveBeenCalledOnce()
    expect(wallet.signAction).not.toHaveBeenCalled()
    expect(relay.sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: expect.any(String) }), host)
    expect(JSON.parse(relay.sendMessage.mock.calls[0][0].body)).toMatchObject({ transaction: token.transaction })
    expect(listSavedPayments(store, active.sender, active.chain)).toEqual([])
  })

  it('does not replace a changed recovery record with an unsaved in-memory original', async () => {
    const { active, store, values, relay, funding } = fixture()
    const persist = store.setItem
    store.setItem = (name, value) => {
      if (JSON.parse(value).state === 'pending') throw new Error('quota exceeded')
      persist(name, value)
    }
    await expect(sendSavedPayment(active, store, recipient, amount, id, funding, relay)).rejects.toThrow(/signed/)
    const [pending] = listSavedPayments(store, active.sender, active.chain)
    const [name, value] = [...values][0]
    values.set(name, JSON.stringify({ ...JSON.parse(value), amount: amount + 1 }))
    store.setItem = persist
    await expect(deliverSavedPayment(active, store, pending, relay)).rejects.toThrow(/could not be read/)
    expect(JSON.parse(values.get(name)!).amount).toBe(amount + 1)
    expect(funding.createPaymentToken).toHaveBeenCalledOnce()
    expect(relay.sendMessage).not.toHaveBeenCalled()
  })

  it('reopens a failed post-sign save from the wallet checkpoint and delivers the exact original', async () => {
    const { run, active, store, values, wallet, relay, pendingSignActions, reference } = quoteFixture()
    wallet.signAction.mockImplementationOnce(async () => {
      const signed = Transaction.fromAtomicBEEF(pendingSignActions[reference].tx.toAtomicBEEF())
      signed.inputs[0].unlockingScript = UnlockingScript.fromHex('51')
      return { tx: signed.toAtomicBEEF() }
    })
    const persist = store.setItem
    store.setItem = (name, value) => {
      if (JSON.parse(value).state === 'pending') throw new Error('quota exceeded after signing')
      persist(name, value)
    }
    await expect(run()).rejects.toThrow(/signed.*Free some space/)
    expect(wallet.signAction).toHaveBeenCalledOnce()
    expect(relay.sendMessage).not.toHaveBeenCalled()
    const signed = Transaction.fromAtomicBEEF((await wallet.signAction.mock.results[0].value).tx)
    // A new Storage wrapper models reopening, without the old in-memory token.
    const reopened = { ...store, setItem: persist }
    const [original] = listSavedPayments(reopened, active.sender, active.chain)
    expect(original).toMatchObject({ state: 'creating', checkpoint: { reference } })
    wallet.listActions.mockResolvedValue({ totalActions: 1, actions: [{ isOutgoing: true,
      labels: [`peacock send ${id}`], txid: signed.id('hex'), status: 'unproven', satoshis: -25, description: 'PeerPay payment', version: 1, lockTime: 0 }] })
    const { storage, remote, rpc } = await remoteRecovery(active, [recoveryRequest(signed)])
    expect(remote.isStorageProvider()).toBe(false)
    await expect(storage.runAsStorageProvider(async (): Promise<void> => undefined)).rejects.toThrow(/does not support/)
    await expect(checkSavedPayment(active, reopened, original)).resolves.toMatch(/Original payment recovered.*same payment/)
    expect(rpc.mock.calls.filter(([method]) => method === 'findProvenTxReqs')).toEqual([
      ['findProvenTxReqs', [{ partial: { txid: signed.id('hex') }, paged: { limit: 2 } }]]
    ])
    const [pending] = listSavedPayments(reopened, active.sender, active.chain)
    expect(pending.state).toBe('pending')
    await deliverSavedPayment(active, reopened, pending, relay)
    expect(wallet.createAction).toHaveBeenCalledOnce()
    expect(wallet.signAction).toHaveBeenCalledOnce()
    expect(relay.sendMessage).toHaveBeenCalledOnce()
    expect(Transaction.fromAtomicBEEF(JSON.parse(relay.sendMessage.mock.calls[0][0].body).transaction).id('hex')).toBe(signed.id('hex'))
    expect([...values.values()].map(value => JSON.parse(value).state)).toEqual(['delivered'])
  })

  it.each(['missing', 'ambiguous', 'wrong transaction', 'changed template', 'unsigned', 'profile', 'network'])('refuses %s recovery without signing or delivering again', async failure => {
    const { run, active, store, wallet, relay, pendingSignActions, reference } = quoteFixture()
    wallet.signAction.mockImplementationOnce(async () => {
      const signed = Transaction.fromAtomicBEEF(pendingSignActions[reference].tx.toAtomicBEEF())
      signed.inputs[0].unlockingScript = UnlockingScript.fromHex('51')
      throw Object.assign(new Error('sign response lost'), { signed })
    })
    await expect(run()).rejects.toThrow(/Don’t pay again/)
    const [original] = listSavedPayments(store, active.sender, active.chain)
    expect(original.checkpoint?.reference).toBe(reference)
    const rejected = await wallet.signAction.mock.results[0].value.catch((error: Error & { signed: Transaction }) => error.signed)
    const signed = Transaction.fromAtomicBEEF(rejected.toAtomicBEEF())
    if (failure === 'changed template') signed.outputs[0].satoshis += 1
    if (failure === 'unsigned') signed.inputs[0].unlockingScript = new UnlockingScript([])
    const history = { totalActions: 1, actions: [{ isOutgoing: true, labels: [`peacock send ${id}`],
      txid: signed.id('hex'), status: 'unproven' as const, satoshis: -25, description: 'PeerPay payment', version: 1, lockTime: 0 }] }
    if (failure === 'missing') { history.totalActions = 0; history.actions = [] }
    if (failure === 'ambiguous') { history.totalActions = 2; history.actions = [history.actions[0], history.actions[0]] }
    if (failure === 'wrong transaction') history.actions[0].txid = 'ff'.repeat(32)
    wallet.listActions.mockResolvedValue(history)
    await remoteRecovery(active, [recoveryRequest(signed)])
    if (failure === 'profile') wallet.getPublicKey.mockResolvedValueOnce({ publicKey: recipient })
    if (failure === 'network') wallet.getNetwork.mockResolvedValueOnce({ network: 'mainnet' })
    await expect(checkSavedPayment(active, store, original)).rejects.toThrow()
    expect(listSavedPayments(store, active.sender, active.chain)).toEqual([original])
    expect(wallet.createAction).toHaveBeenCalledOnce()
    expect(wallet.signAction).toHaveBeenCalledOnce()
    expect(relay.sendMessage).not.toHaveBeenCalled()
    await expect(run()).rejects.toThrow(/already saved/)
  })

  it.each(['sending', 'unprocessed', 'unproven', 'completed'] as const)
  ('recovers a lost signing reply from its exact %s action without waiting for confirmation', async status => {
    const { run, active, store, wallet, relay, pendingSignActions, reference } = quoteFixture()
    let originalTx: Transaction
    wallet.signAction.mockImplementationOnce(async () => {
      originalTx = Transaction.fromAtomicBEEF(pendingSignActions[reference].tx.toAtomicBEEF())
      originalTx.inputs[0].unlockingScript = UnlockingScript.fromHex('51')
      throw new Error('sign response lost after storage commit')
    })
    await expect(run()).rejects.toThrow(/Don’t pay again/)
    const [original] = listSavedPayments(store, active.sender, active.chain)
    wallet.listActions.mockResolvedValue({ totalActions: 1, actions: [{ isOutgoing: true, labels: [`peacock send ${id}`], txid: originalTx!.id('hex'), status, satoshis: -25, description: 'PeerPay payment', version: 1, lockTime: 0 }] })
    const request = recoveryRequest(originalTx!)
    request.status = status === 'unproven' ? 'unmined' : status
    await remoteRecovery(active, [request])
    await expect(checkSavedPayment(active, store, original)).resolves.toMatch(/Original payment recovered/)
    const [pending] = listSavedPayments(store, active.sender, active.chain)
    await deliverSavedPayment(active, store, pending, relay)
    expect(wallet.createAction).toHaveBeenCalledOnce()
    expect(wallet.signAction).toHaveBeenCalledOnce()
    expect(relay.sendMessage).toHaveBeenCalledOnce()
  })

  it.each(['missing', 'ambiguous', 'different request', 'different raw transaction', 'missing inputs',
    'incomplete inputs', 'txid-only inputs', 'corrupt inputs', 'invalid', 'doubleSpend', 'nosend', 'unknown', 'unavailable'])
  ('retains the original when remote recovery evidence is %s', async failure => {
    const { run, active, store, wallet, relay, pendingSignActions, reference } = quoteFixture()
    const signed = () => {
      const tx = Transaction.fromAtomicBEEF(pendingSignActions[reference].tx.toAtomicBEEF())
      tx.inputs[0].unlockingScript = UnlockingScript.fromHex('51')
      return tx
    }
    wallet.signAction.mockRejectedValueOnce(new Error('sign response lost after storage commit'))
    await expect(run()).rejects.toThrow(/Don’t pay again/)
    const tx = signed()
    const [original] = listSavedPayments(store, active.sender, active.chain)
    wallet.listActions.mockResolvedValue({ totalActions: 1, actions: [{ isOutgoing: true,
      labels: [`peacock send ${id}`], txid: tx.id('hex'), status: 'unproven', satoshis: -25,
      description: 'PeerPay payment', version: 1, lockTime: 0 }] })
    const request = recoveryRequest(tx)
    const requests = failure === 'missing' ? [] : failure === 'ambiguous' ? [request, { ...request }] : [request]
    if (failure === 'different request') request.txid = 'ff'.repeat(32)
    if (failure === 'different raw transaction') {
      const other = Transaction.fromBinary(tx.toBinary())
      other.lockTime += 1
      request.rawTx = other.toBinary()
    }
    if (failure === 'missing inputs') request.inputBEEF = undefined
    if (failure === 'incomplete inputs') request.inputBEEF = new Beef().toBinary()
    if (failure === 'txid-only inputs') {
      const inputs = new Beef()
      inputs.mergeTxidOnly(tx.inputs[0].sourceTransaction!.id('hex'))
      request.inputBEEF = inputs.toBinary()
    }
    if (failure === 'corrupt inputs') request.inputBEEF = [0, 1, 2]
    if (['invalid', 'doubleSpend', 'nosend', 'unknown'].includes(failure)) request.status = failure as TableProvenTxReq['status']
    const { rpc } = await remoteRecovery(active, requests)
    if (failure === 'unavailable') rpc.mockRejectedValueOnce(new Error('storage unavailable'))
    await expect(checkSavedPayment(active, store, original)).rejects.toThrow(/may have gone through.*Don’t pay again/)
    expect(listSavedPayments(store, active.sender, active.chain)).toEqual([original])
    expect(wallet.createAction).toHaveBeenCalledOnce()
    expect(wallet.signAction).toHaveBeenCalledOnce()
    expect(relay.sendMessage).not.toHaveBeenCalled()
    expect(rpc.mock.calls.every(([method]) => ['makeAvailable', 'findOrInsertUser', 'getCapabilities', 'findProvenTxReqs'].includes(method))).toBe(true)
    await expect(run()).rejects.toThrow(/already saved/)
  })

  it('also recovers the exact original through the published local provider API', async () => {
    const { run, active, store, wallet, relay, pendingSignActions, reference } = quoteFixture()
    wallet.signAction.mockRejectedValueOnce(new Error('sign response lost after storage commit'))
    await expect(run()).rejects.toThrow(/Don’t pay again/)
    const tx = Transaction.fromAtomicBEEF(pendingSignActions[reference].tx.toAtomicBEEF())
    tx.inputs[0].unlockingScript = UnlockingScript.fromHex('51')
    const [original] = listSavedPayments(store, active.sender, active.chain)
    wallet.listActions.mockResolvedValue({ totalActions: 1, actions: [{ isOutgoing: true,
      labels: [`peacock send ${id}`], txid: tx.id('hex'), status: 'unproven', satoshis: -25,
      description: 'PeerPay payment', version: 1, lockTime: 0 }] })
    const local = new WalletStorageIdb({ chain: 'test', feeModel: { model: 'sat/kb', value: 1 }, commissionSatoshis: 0 })
    local.dbName = crypto.randomUUID()
    try {
      await local.migrate('Recovery fixture', '1'.repeat(64))
      await local.insertProvenTxReq(recoveryRequest(tx))
      const storage = new WalletBackupStorageManager(active.sender)
      await storage.addWalletStorageProvider(local)
      Object.assign(wallet, { storage })
      expect(storage.isActiveStorageProvider()).toBe(true)
      await expect(checkSavedPayment(active, store, original)).resolves.toMatch(/Original payment recovered/)
      const [pending] = listSavedPayments(store, active.sender, active.chain)
      await deliverSavedPayment(active, store, pending, relay)
      expect(wallet.createAction).toHaveBeenCalledOnce()
      expect(wallet.signAction).toHaveBeenCalledOnce()
      expect(relay.sendMessage).toHaveBeenCalledOnce()
      expect(Transaction.fromAtomicBEEF(JSON.parse(relay.sendMessage.mock.calls[0][0].body).transaction).id('hex')).toBe(tx.id('hex'))
    } finally {
      await local.destroy()
      await deleteDB(local.dbName)
    }
  })

  it('stops before signing if its recovery checkpoint cannot be saved', async () => {
    const { run, active, store, wallet, relay, abortAction } = quoteFixture()
    const persist = store.setItem
    store.setItem = (name, value) => {
      if (JSON.parse(value).checkpoint) throw new Error('checkpoint storage unavailable')
      persist(name, value)
    }
    await expect(run()).rejects.toBeInstanceOf(SavedPaymentNotSent)
    expect(wallet.signAction).not.toHaveBeenCalled()
    expect(abortAction).toHaveBeenCalledOnce()
    expect(relay.sendMessage).not.toHaveBeenCalled()
    expect(listSavedPayments(store, active.sender, active.chain)).toEqual([])
  })

  it('keeps an unknown creation and checks the exact wallet label without funding again', async () => {
    const { active, store, relay, funding, wallet } = fixture()
    funding.createPaymentToken.mockRejectedValueOnce(new Error('Wallet response lost'))
    await expect(sendSavedPayment(active, store, recipient, amount, id, funding, relay)).rejects.toThrow('Don’t pay again')
    const [pending] = listSavedPayments(store, active.sender, active.chain)
    expect(pending.state).toBe('creating')
    await expect(checkSavedPayment(active, store, pending)).resolves.toMatch(/Wallet record found.*ask the recipient.*Don’t pay again/i)
    expect(wallet.listActions).toHaveBeenCalledWith({ labels: [`peacock send ${id}`], labelQueryMode: 'all', includeLabels: true, limit: 2 }, active.originator)
    await expect(deliverSavedPayment(active, store, pending, relay)).rejects.toThrow('Review the saved payment')
    expect(relay.sendMessage).not.toHaveBeenCalled()
    expect(wallet.createAction).not.toHaveBeenCalled()
  })

  it('does not infer failure or delivery from a missing wallet record', async () => {
    const { active, store, relay, funding, wallet } = fixture()
    funding.createPaymentToken.mockRejectedValueOnce(new Error('Wallet response lost'))
    await expect(sendSavedPayment(active, store, recipient, amount, id, funding, relay)).rejects.toThrow('Don’t pay again')
    const [pending] = listSavedPayments(store, active.sender, active.chain)
    wallet.listActions.mockResolvedValueOnce({ totalActions: 0, actions: [] })
    const result = await checkSavedPayment(active, store, pending)
    expect(result).toMatch(/wallet activity.*ask the recipient.*Don’t pay again/)
    expect(result).not.toMatch(/wait|confirm|sync|failed|retry/i)
    expect(funding.createPaymentToken).toHaveBeenCalledOnce()
    expect(relay.sendMessage).not.toHaveBeenCalled()
    expect(listSavedPayments(store, active.sender, active.chain)).toEqual([pending])
  })

  it('keeps journal entries across a network switch and refuses a mismatched wallet or host', async () => {
    const { active, store, values, relay, funding, wallet } = fixture()
    relay.sendMessage.mockRejectedValueOnce(new Error('Offline'))
    await expect(sendSavedPayment(active, store, recipient, amount, id, funding, relay)).rejects.toThrow()
    expect(isSavedPaymentStorageKey([...values.keys()][0])).toBe(true)
    expect(isSavedPaymentStorageKey('peacock:terratestnet:wallet:v1:snap')).toBe(false)
    prepareWalletEnvironmentSwitch('mainnet', store, { clear() {} })
    expect(listSavedPayments(store, active.sender, 'main')).toEqual([])
    const [pending] = listSavedPayments(store, active.sender, 'ttn')
    await expect(deliverSavedPayment({ ...active, host: 'https://other.example' }, store, pending, relay)).rejects.toThrow('Open the sending wallet')
    wallet.getNetwork.mockResolvedValueOnce({ network: 'mainnet' })
    await expect(deliverSavedPayment(active, store, pending, relay)).rejects.toThrow('network changed')
    expect(relay.sendMessage).toHaveBeenCalledTimes(1)
  })

  it('saves the returned token if the sender switches wallets before delivery', async () => {
    const { active, store, relay, funding, token } = fixture()
    funding.createPaymentToken.mockImplementationOnce(async () => {
      vi.mocked(active.assertCurrent).mockImplementationOnce(() => { throw new Error('Wallet changed') })
      return token
    })
    await expect(sendSavedPayment(active, store, recipient, amount, id, funding, relay)).rejects.toThrow('Wallet changed')
    expect(relay.sendMessage).not.toHaveBeenCalled()
    const [pending] = listSavedPayments(store, active.sender, active.chain)
    expect(pending.state).toBe('pending')
    await deliverSavedPayment(active, store, pending, relay)
    expect(funding.createPaymentToken).toHaveBeenCalledOnce()
    expect(relay.sendMessage).toHaveBeenCalledOnce()
  })

  it('does not start a transaction when the device cannot save the intent', async () => {
    const { active, store, relay, funding } = fixture()
    store.setItem = () => { throw new Error('Storage quota exceeded') }
    await expect(sendSavedPayment(active, store, recipient, amount, id, funding, relay)).rejects.toThrow('did not start a transaction')
    expect(funding.createPaymentToken).not.toHaveBeenCalled()
  })

  it('refuses a changed recipient derivation and a relay attempt to create another action', async () => {
    const { active, store, relay, funding, wallet } = fixture()
    relay.sendMessage.mockRejectedValueOnce(new Error('Offline'))
    await expect(sendSavedPayment(active, store, recipient, amount, id, funding, relay)).rejects.toThrow()
    const [pending] = listSavedPayments(store, active.sender, 'ttn')
    wallet.getPublicKey.mockImplementationOnce(async () => ({ publicKey: active.sender }))
      .mockResolvedValueOnce({ publicKey: recipient })
    await expect(deliverSavedPayment(active, store, pending, relay)).rejects.toThrow('could not be verified')
    const sendMessage = vi.spyOn(PeerPayClient.prototype, 'sendMessage').mockImplementation(async function (this: PeerPayClient) {
      const underlying = Reflect.get(this, 'walletClient') as WalletInterface
      await underlying.createAction({ description: 'Relay retry fee' })
      throw new Error('A relay retry could create an action')
    })
    await expect(deliverSavedPayment(active, store, pending)).rejects.toThrow('You won’t pay twice')
    expect(sendMessage).toHaveBeenCalledOnce()
    expect(wallet.createAction).not.toHaveBeenCalled()
  })

  it('keeps a corrupt journal closed to funding', async () => {
    const { active, store, values, relay, funding } = fixture()
    funding.createPaymentToken.mockRejectedValueOnce(new Error('Wallet response lost'))
    await expect(sendSavedPayment(active, store, recipient, amount, id, funding, relay)).rejects.toThrow()
    values.set([...values.keys()][0], '{')
    await expect(sendSavedPayment(active, store, recipient, amount, second, funding, relay)).rejects.toThrow('could not be read')
    expect(funding.createPaymentToken).toHaveBeenCalledTimes(1)
  })
})

describe('payment notice compatibility', () => {
  it('accepts either shape over inbox, recheck and live paths and refuses conflicting instructions', async () => {
    const { active, token } = fixture()
    const client = new PeerPayClient({ walletClient: active.wallet, messageBoxHost: host, originator: active.originator })
    const { customInstructions, ...rest } = token
    const top = { ...rest, ...customInstructions }
    const message = { messageId: id, sender: recipient, body: JSON.stringify(top), created_at: new Date().toISOString(), updated_at: new Date().toISOString() }
    const conflicting = { ...message, messageId: 'bad', body: JSON.stringify({ ...top, customInstructions, derivationSuffix: 'AQ==' }) }
    const nested = { ...message, messageId: second, body: JSON.stringify(token) }
    const incomplete = { ...message, messageId: 'partial', body: JSON.stringify({ ...token, derivationPrefix: top.derivationPrefix }) }
    vi.spyOn(MessageBoxClient.prototype, 'listMessages').mockResolvedValue([message, nested, conflicting, incomplete])
    const list = await client.listIncomingPayments(host)
    expect(list.map(item => item.messageId)).toEqual([id, second])
    expect(list[0].token.customInstructions).toEqual(customInstructions)
    vi.spyOn(MessageBoxClient.prototype, 'listMessagesLite').mockResolvedValue([message])
    expect(await client.findIncomingPaymentsByMessageId(id, host)).toHaveLength(1)
    vi.spyOn(MessageBoxClient.prototype, 'listenForLiveMessages').mockImplementation(async ({ onMessage }) => {
      onMessage(message)
      onMessage(conflicting)
    })
    const onPayment = vi.fn()
    await client.listenForLivePayments({ onPayment, overrideHost: host })
    expect(onPayment).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageId: id, sender: recipient }))
  })

  it('redelivers the original legacy bytes and never funds again, even after a failed verification', async () => {
    const { active, store, values, relay, funding, token } = fixture()
    relay.sendMessage.mockRejectedValueOnce(new Error('offline'))
    await expect(sendSavedPayment(active, store, recipient, amount, id, funding, relay)).rejects.toThrow('You won’t pay twice')
    const [key, value] = [...values][0]
    const retry = (body: string) => {
      values.set(key, JSON.stringify({ ...JSON.parse(value), body }))
      return deliverSavedPayment(active, store, listSavedPayments(store, active.sender, active.chain)[0], relay)
    }
    await expect(retry(JSON.stringify({ ...token, outputIndex: 1 }))).rejects.toThrow('could not be verified')
    await expect(retry(JSON.stringify({ ...token, ...token.customInstructions, derivationPrefix: 'AQ==' }))).rejects.toThrow('could not be verified')
    expect(relay.sendMessage).toHaveBeenCalledTimes(1)
    const original = JSON.stringify(token)
    await retry(original)
    expect(relay.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ body: original }), host)
    expect(funding.createPaymentToken).toHaveBeenCalledOnce()
    expect(listSavedPayments(store, active.sender, active.chain)).toEqual([])
  })
})

describe('recipient routing and ticket identity', () => {
  const main = resolveWalletEnvironment('main').messageBoxHost
  const advert = (host: string) => ({ host } as Awaited<ReturnType<PeerPayClient['queryAdvertisements']>>[number])
  const desktopLink = `peerpay:${recipient}?url=${encodeURIComponent(BSV_DESKTOP_INBOX)}&network=main&sats=${amount}`

  it('pins TTN delivery and retry to the staging relay and TTN resolver without a directory lookup', async () => {
    const { active, store, funding } = fixture()
    const directory = vi.spyOn(MessageBoxClient.prototype, 'queryAdvertisements').mockResolvedValue([])
    const send = vi.spyOn(PeerPayClient.prototype, 'sendMessage').mockRejectedValue(new Error('Offline'))
    await expect(sendSavedPayment(active, store, recipient, amount, id, funding)).rejects.toThrow('You won’t pay twice')
    const [pending] = listSavedPayments(store, active.sender, 'ttn')
    await expect(deliverSavedPayment(active, store, pending)).rejects.toThrow('You won’t pay twice')
    expect(funding.createPaymentToken).toHaveBeenCalledOnce()
    expect(directory).not.toHaveBeenCalled()
    expect(send.mock.calls.map(([, destination]) => destination)).toEqual([host, host])
    for (const client of send.mock.contexts) {
      expect(client).toMatchObject({ host, networkPreset: 'teratestnet', lookupResolver: { networkPreset: 'teratestnet' } })
    }
  })

  it('routes and journals a signed destination before funding, then retries the same notice on the same host', async () => {
    const { active, wallet, relay, funding, store, token } = fixture()
    const sender = { ...active, chain: 'main' as const, host: main }
    wallet.getNetwork.mockResolvedValue({ network: 'mainnet' })
    const query = vi.spyOn(MessageBoxClient.prototype, 'queryAdvertisements')
      .mockResolvedValueOnce([advert(BSV_DESKTOP_INBOX), advert(BSV_DESKTOP_INBOX + '/')])
      .mockResolvedValue([advert(main)])
    funding.createPaymentToken.mockImplementationOnce(async () => {
      expect(listSavedPayments(store, sender.sender, sender.chain)[0]).toMatchObject({ state: 'creating', host: main, deliveryHost: BSV_DESKTOP_INBOX })
      return token
    })
    relay.sendMessage.mockRejectedValueOnce(new Error('Lost relay reply'))
    await expect(sendSavedPayment(sender, store, recipient, amount, id, funding, relay)).rejects.toThrow('You won’t pay twice')
    const [pending] = listSavedPayments(store, sender.sender, sender.chain)
    await deliverSavedPayment(sender, store, pending, relay)
    expect(query).toHaveBeenCalledExactlyOnceWith(recipient)
    expect(funding.createPaymentToken).toHaveBeenCalledOnce()
    expect(relay.sendMessage.mock.calls[0][1]).toBe(BSV_DESKTOP_INBOX)
    expect(relay.sendMessage.mock.calls[0]).toEqual(relay.sendMessage.mock.calls[1])
  })

  it.each([[], [advert(main), advert(BSV_DESKTOP_INBOX)], [advert(host)]].map(routes => ({ routes })))('refuses to fund an unknown, conflicting or test destination on mainnet', async ({ routes }) => {
    const { active, wallet, store, relay, funding } = fixture()
    const sender = { ...active, chain: 'main' as const, host: main }
    wallet.getNetwork.mockResolvedValue({ network: 'mainnet' })
    vi.spyOn(MessageBoxClient.prototype, 'queryAdvertisements').mockResolvedValue(routes)
    await expect(sendSavedPayment(sender, store, recipient, amount, id, funding, relay)).rejects.toThrow(/No payment was created.*payment link/)
    expect(funding.createPaymentToken).not.toHaveBeenCalled()
    expect(relay.sendMessage).not.toHaveBeenCalled()
    expect(store.length).toBe(0)
  })

  it('uses only an explicit matching known payment link and isolates TTN', async () => {
    const queryAdvertisements = vi.fn()
    const client = { queryAdvertisements }
    expect(parseReceivingLink(receivingLink(recipient, 'main')!, 'main')).toMatchObject({ identityKey: recipient, host: main })
    expect(receivingLink(recipient, 'ttn')).toBeUndefined()
    await expect(resolvePaymentRoute(client, recipient, 'main', amount, desktopLink)).resolves.toBe(BSV_DESKTOP_INBOX)
    await expect(resolvePaymentRoute(client, recipient, 'ttn', amount)).resolves.toBe(host)
    await expect(resolvePaymentRoute(client, recipient, 'ttn', amount, desktopLink)).rejects.toThrow()
    await expect(resolvePaymentRoute(client, recipient, 'main', amount + 1, desktopLink)).rejects.toThrow()
    await expect(resolvePaymentRoute(client, owner.toString(), 'main', amount, desktopLink)).rejects.toThrow()
    expect(queryAdvertisements).not.toHaveBeenCalled()
    for (const bad of [desktopLink + '&url=' + main, desktopLink + '&sats=2', desktopLink + '&unknown=a', desktopLink.replace('network=main', 'network=ttn'), desktopLink.replace(encodeURIComponent(BSV_DESKTOP_INBOX), 'https://other.example')]) {
      expect(parseReceivingLink(bad, 'main')).toBeUndefined()
    }
    for (const bad of ['http://inbox.bsvblockchain.tech', 'https://127.0.0.1', 'https://box.local', 'https://localhost', 'https://[::1]', main + '?x=1', host]) {
      expect(allowedDeliveryHost(bad, 'main')).toBe(false)
    }
  })

  it('rejects a replaced notice on authenticated recheck before settlement', async () => {
    const { active, token, wallet } = fixture()
    const client = new PeerPayClient({ walletClient: active.wallet, messageBoxHost: host, originator: active.originator })
    const row = { messageId: id, sender: recipient, body: JSON.stringify(token), created_at: new Date().toISOString(), updated_at: new Date().toISOString() }
    vi.spyOn(MessageBoxClient.prototype, 'listMessages').mockResolvedValue([row])
    const [selected] = await client.listIncomingPayments(host)
    vi.spyOn(MessageBoxClient.prototype, 'listMessagesLite').mockResolvedValue([{ ...row, body: JSON.stringify({ ...token, amount: amount + 1 }) }])
    const acknowledge = vi.spyOn(MessageBoxClient.prototype, 'acknowledgeMessage')
    await expect(client.acceptPayment(selected)).rejects.toThrow(/changed|exactly once/)
    expect(acknowledge).not.toHaveBeenCalled()
    expect(wallet.createAction).not.toHaveBeenCalled()
  })
})
