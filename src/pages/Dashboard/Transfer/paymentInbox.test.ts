import { afterEach, describe, expect, it, vi } from 'vitest'
import { MessageBoxClient, type IncomingPayment, type PeerMessage } from '@bsv/message-box-client'
import { Beef, LockingScript, MerklePath, P2PKH, PrivateKey, Transaction, UnlockingScript, Utils, type LookupResolver, type WalletInterface } from '@bsv/sdk'
import type { TableOutput } from '@bsv/wallet-toolbox-client'
import { resolveWalletEnvironment } from '../../../config'
import { receivePayment, reviewIncomingPayments } from './peerPayAcceptance'
import { PaymentInbox } from './paymentInbox'

const host = resolveWalletEnvironment('ttn').messageBoxHost
const sender = PrivateKey.fromHex('02').toPublicKey().toString()
const owner = PrivateKey.fromHex('01').toPublicKey()
const instructions = { derivationPrefix: 'cHJlZml4', derivationSuffix: 'c3VmZml4' }
function original(amount: number) {
  const source = new Transaction()
  source.addOutput({ lockingScript: LockingScript.fromHex('51'), satoshis: 60 })
  const tx = new Transaction()
  tx.addInput({ sourceTransaction: source, sourceOutputIndex: 0, unlockingScript: new UnlockingScript([]) })
  tx.addOutput({ satoshis: 1, lockingScript: LockingScript.fromHex('51') })
  tx.addOutput({ satoshis: amount, lockingScript: new P2PKH().lock(owner.toAddress()) })
  return tx
}

const one = original(25)
const two = original(26)
function notice(tx: Transaction, bytes: number[] | string = tx.toAtomicBEEF()): PeerMessage {
  return { sender, messageId: 'reused', created_at: '', updated_at: '',
    body: { amount: tx.outputs[1].satoshis, outputIndex: 1, transaction: bytes, customInstructions: instructions } }
}

function fixture(first: PeerMessage) {
  const inbox = [first]
  const credits = new Map<string, TableOutput>()
  const events: string[] = []
  const internalizeAction = vi.fn(async ({ tx, outputs }) => {
    const transaction = Transaction.fromAtomicBEEF(tx)
    const txid = transaction.id('hex')
    const vout = outputs[0].outputIndex
    events.push('credit')
    credits.set(txid, { userId: 4, txid, vout, satoshis: transaction.outputs[vout].satoshis, ...outputs[0].paymentRemittance } as TableOutput)
    return { accepted: true }
  })
  const wallet = { getPublicKey: vi.fn(async (_args?: {identityKey?:boolean}) => ({ publicKey: owner.toString() })), getNetwork:vi.fn(async () => ({ network:'testnet' })), internalizeAction }
  const create = () => new PaymentInbox({ walletClient: wallet as unknown as WalletInterface, chain: 'ttn' })
  const storage = { getAuth:vi.fn().mockResolvedValue({userId:4}), findOutputs: vi.fn(async ({partial}) => [credits.get(partial.txid)].filter(Boolean)) }
  vi.spyOn(MessageBoxClient.prototype, 'listMessages').mockImplementation(async () => structuredClone(inbox))
  const lite = vi.spyOn(MessageBoxClient.prototype, 'listMessagesLite').mockImplementation(async () => structuredClone(inbox))
  const ack = vi.spyOn(MessageBoxClient.prototype, 'acknowledgeMessage').mockImplementation(async () => {
    events.push('ack')
    inbox.length = 0
    return 'success'
  })
  const accept = async (client = create(), reviewed?: IncomingPayment) => {
    const selected = reviewed ?? (await client.listIncomingPayments(host))[0]
    return receivePayment(client, selected, { storage, isCurrent: () => true })
  }
  return { inbox, credits, internalizeAction, events, ack, lite, create, accept, storage, wallet }
}

afterEach(() => vi.restoreAllMocks())
describe('Peacock payment inbox', () => {
  it.each(['ttn', 'main'] as const)('keeps %s device registration and directory lookup on the selected network', async chain => {
    const { messageBoxHost, networkPreset } = resolveWalletEnvironment(chain)
    const wallet = { getPublicKey: async () => ({ publicKey: sender }), createAction: vi.fn() }
    const client = new PaymentInbox({ walletClient: wallet as unknown as WalletInterface, chain })
    const registration = vi.spyOn(client.authFetch, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ status: 'success', message: 'Registered', deviceId: 1 }),
      { headers: { 'x-bsv-auth-identity-key': sender } }
    ))
    const resolver = Reflect.get(client, 'lookupResolver') as LookupResolver
    const directory = vi.spyOn(resolver, 'query').mockRejectedValue(new Error('Offline'))
    await client.registerDevice({ fcmToken: 'offline-fixture', platform: 'web' })
    // Exercise the registration preflight only. An unreachable directory cannot fund an advertisement.
    await expect(client.anointHost(messageBoxHost)).rejects.toThrow('Cannot verify existing Message Box advertisements')
    expect(wallet.createAction).not.toHaveBeenCalled()
    expect(registration.mock.calls[0][0]).toBe(`${messageBoxHost}/registerDevice`)
    expect(directory).toHaveBeenCalledWith(expect.objectContaining({ service: 'ls_messagebox' }))
    expect(Reflect.get(resolver, 'networkPreset')).toBe(networkPreset)
    expect(Reflect.get(client, 'networkPreset')).toBe(networkPreset)
  })

  it('accepts distinct originals when a relay ID is reused after reopening', async () => {
    const f = fixture(notice(one))
    await f.accept()
    f.inbox.push(notice(two))
    await f.accept()
    expect([...f.credits.keys()]).toEqual([one.id('hex'), two.id('hex')])
    expect(f.events).toEqual(['credit', 'ack', 'credit', 'ack'])
    expect(await f.create().listIncomingPayments(host)).toEqual([])
  })

  it.each(['bytes', 'base64'])('credits the exact legacy %s output and only acknowledges after wallet acceptance', async format => {
    const f = fixture(notice(one, format === 'bytes' ? one.toBEEF() : Utils.toBase64(one.toBEEF())))
    await f.accept()
    expect(f.credits.get(one.id('hex'))).toMatchObject({ senderIdentityKey: sender, vout: 1, satoshis: 25 })
    expect(f.events).toEqual(['credit', 'ack'])
    expect(f.ack).toHaveBeenCalledExactlyOnceWith({ messageIds: ['reused'], host })
    f.inbox.push({ ...notice(one), messageId: 'redelivery' })
    await expect(f.accept()).resolves.toBe('already-received')
    expect(f.events).toEqual(['credit', 'ack'])
    expect(f.inbox).toHaveLength(1)
  })

  it('does not acknowledge a replacement arriving during the original wallet write', async () => {
    const f = fixture(notice(one))
    f.lite.mockResolvedValueOnce([notice(one)]).mockResolvedValueOnce([notice(two)])
    await f.accept()
    expect(f.events).toEqual(['credit'])
    f.inbox[0] = notice(two)
    await f.accept()
    expect(f.events).toEqual(['credit', 'credit', 'ack'])
    expect(f.credits.size).toBe(2)
  })

  it('identifies changed proof before import separately from a lost wallet response', async () => {
    const f = fixture(notice(one))
    const client = f.create()
    const [selected] = await client.listIncomingPayments(host)
    f.lite.mockResolvedValueOnce([notice(two)])
    await expect(f.accept(client, selected)).rejects.toMatchObject({name:'PaymentNotImported'})
    expect(f.internalizeAction).not.toHaveBeenCalled()
    f.lite.mockResolvedValueOnce([notice(one)])
    f.internalizeAction.mockRejectedValueOnce(new Error('Lost import response'))
    await expect(f.accept(client, selected)).rejects.not.toMatchObject({name:'PaymentNotImported'})
    expect(f.internalizeAction).toHaveBeenCalledOnce()
  })

  it('recovers a lost acknowledgement without repeating the credit or deleting by ID', async () => {
    const f = fixture(notice(one, one.toBEEF(false)))
    f.ack.mockRejectedValueOnce(new Error('Relay unavailable'))
    await expect(f.accept()).resolves.toBe('received')
    expect(f.inbox).toHaveLength(1)
    expect(f.events).toEqual(['credit'])
    // A fresh client has no prior in-memory acceptance or source bindings.
    const reopened = f.create()
    const listed = await reopened.listIncomingPayments(host)
    const storage = { ...f.storage, getAuth: vi.fn().mockResolvedValue({ userId: 4 }) }
    const review = await reviewIncomingPayments(listed, { storage, isCurrent: () => true })
    expect(review).toEqual({ pending: [], credited: listed, uncertain: [] })
    expect(f.internalizeAction).toHaveBeenCalledOnce()
    expect(f.ack).toHaveBeenCalledOnce()
    await expect(f.accept(reopened)).resolves.toBe('already-received')
    expect(f.internalizeAction).toHaveBeenCalledOnce()
    expect(f.credits.size).toBe(1)
    expect(f.ack).toHaveBeenCalledOnce()
    expect(f.events).toEqual(['credit'])
    expect(await f.create().listIncomingPayments(host)).toHaveLength(1)
    // The notification can change even after a successful indexed read.
    f.inbox[0] = notice(two)
    await expect(f.accept()).resolves.toBe('received')
    expect([...f.credits.keys()]).toEqual([one.id('hex'), two.id('hex')])
    expect(f.events).toEqual(['credit', 'credit', 'ack'])
  })

  it.each(['bytes', 'base64'])('preserves an incomplete %s notice until its missing parent is available', async format => {
    const incomplete = Transaction.fromHex(one.toHex())
    const bytes = incomplete.toBEEF(true)
    expect(Beef.fromBinaryStrict(bytes).isAtomic(one.id('hex'))).toBe(true)
    expect(() => incomplete.toAtomicBEEF(false)).toThrow()
    const f = fixture(notice(one, format === 'bytes' ? bytes : Utils.toBase64(bytes)))
    const client = f.create()
    const [pending] = await client.listIncomingPayments(host)
    expect(pending.token.transaction).toEqual(bytes)
    await expect(f.accept(client, pending)).rejects.toThrow()
    expect(f.internalizeAction).not.toHaveBeenCalled()
    expect(f.ack).not.toHaveBeenCalled()
    expect(f.inbox).toHaveLength(1)
    f.inbox[0] = notice(one, one.toBEEF(false))
    await expect(f.accept()).resolves.toBe('received')
    expect(f.events).toEqual(['credit', 'ack'])
    expect([...f.credits.keys()]).toEqual([one.id('hex')])
  })

  it('keeps one wallet credit if the same outpoint arrives with a newer proof and another relay ID', async () => {
    const f = fixture(notice(one))
    await f.accept()
    const proven = Transaction.fromAtomicBEEF(one.toAtomicBEEF())
    const parent = proven.inputs[0].sourceTransaction!
    parent.merklePath = MerklePath.fromCoinbaseTxidAndHeight(parent.id('hex'), 200)
    expect(proven.toAtomicBEEF()).not.toEqual(one.toAtomicBEEF())
    f.inbox.push({ ...notice(proven), messageId: 'new-proof' })
    await expect(f.accept()).resolves.toBe('already-received')
    expect(f.events).toEqual(['credit', 'ack'])
    expect(f.inbox).toHaveLength(1)
  })

  it('preserves the authenticated relay binding for a legacy live notice', async () => {
    const f = fixture(notice(one))
    const client = f.create()
    const live = notice(one, one.toBEEF())
    vi.spyOn(MessageBoxClient.prototype, 'listenForLiveMessages').mockImplementation(async ({ onMessage }) => onMessage(live))
    const onPayment = vi.fn()
    await client.listenForLivePayments({ overrideHost: host, onPayment })
    const selected = onPayment.mock.calls[0][0]
    expect(selected.token.transaction).toEqual(one.toAtomicBEEF())
    await f.accept(client, selected)
    expect(f.events).toEqual(['credit', 'ack'])
  })

  it.each(['sender', 'amount', 'outpoint', 'derivation', 'ambiguous'])('refuses an indexed %s mismatch even when the payment object was copied', async change => {
    const f = fixture(notice(one))
    const client = f.create()
    const [selected] = await client.listIncomingPayments(host)
    const replacement = notice(one)
    const body = replacement.body as Record<string, unknown>
    if (change === 'sender') replacement.sender = owner.toString()
    if (change === 'amount') body.amount = 34
    if (change === 'outpoint') body.outputIndex = 0
    if (change === 'derivation') body.customInstructions = { ...instructions, derivationSuffix: 'AQ==' }
    f.lite.mockResolvedValueOnce(change === 'ambiguous' ? [replacement, { ...replacement, body: 'invalid' }] : [replacement])
    await expect(f.accept(client, structuredClone(selected))).rejects.toThrow()
    expect(f.events).toEqual([])
  })

  it('reconciles a lost response against the original credit and keeps a later payment with the same ID', async () => {
    const f = fixture(notice(one))
    const credit = f.internalizeAction.getMockImplementation()!
    f.internalizeAction.mockImplementationOnce(async request => {
      await credit(request)
      f.inbox[0] = notice(two)
      throw new Error('Response lost after credit')
    })
    await expect(f.accept()).resolves.toBe('received')
    expect(f.events).toEqual(['credit'])
    expect(f.ack).not.toHaveBeenCalled()
    await expect(f.accept()).resolves.toBe('received')
    expect([...f.credits.keys()]).toEqual([one.id('hex'), two.id('hex')])
    expect(f.events).toEqual(['credit', 'credit', 'ack'])
  })

  it('keeps the notice when the wallet does not establish receipt', async () => {
    const f = fixture(notice(one))
    f.internalizeAction.mockRejectedValueOnce(new Error('Lost response'))
    await expect(f.accept()).rejects.toThrow()
    expect(f.ack).not.toHaveBeenCalled()
  })

  it('never substitutes a different relay or a declared subject', async () => {
    const bytes = one.toAtomicBEEF()
    bytes[5] ^= 1
    const f = fixture(notice(one, bytes))
    const client = f.create()
    await expect(client.findIncomingPaymentsByMessageId('reused', 'https://other.example.com')).rejects.toThrow()
    await expect(f.accept()).rejects.toThrow()
    expect(f.events).toEqual([])
  })

  it('refuses unrelated plain branches without deleting the notice', async () => {
    const graph = Beef.fromBinaryStrict(one.toBEEF())
    graph.mergeTransaction(two)
    const f = fixture(notice(one, graph.toBinary()))
    await expect(f.accept()).rejects.toThrow()
    expect(f.events).toEqual([])
  })
})


describe('reviewed receipt mutation boundary', () => {
  it.each(['lookup', 'derivation', 'network'])('stops a changed selection during %s before credit', async phase => {
    const f=fixture(notice(one));const client=f.create();const [payment]=await client.listIncomingPayments(host)
    let current=true
    if(phase==='lookup') f.lite.mockImplementationOnce(async()=>{current=false;return [notice(one)]})
    else if(phase==='derivation') f.wallet.getPublicKey.mockImplementation(async args=>{if(!args?.identityKey) current=false;return {publicKey:owner.toString()}})
    else f.wallet.getNetwork.mockImplementation(async()=>({network:'mainnet'}))
    await expect(receivePayment(client,payment,{storage:f.storage,isCurrent:()=>current})).rejects.toThrow()
    expect(f.internalizeAction).not.toHaveBeenCalled()
    expect(f.ack).not.toHaveBeenCalled()
  })
  it('does not acknowledge after selection changes during an accepted write',async()=>{
    const f=fixture(notice(one));const client=f.create();const [payment]=await client.listIncomingPayments(host)
    let current=true
    f.internalizeAction.mockImplementationOnce(async()=>{current=false;return {accepted:true}})
    await expect(receivePayment(client,payment,{storage:f.storage,isCurrent:()=>current})).rejects.not.toMatchObject({name:'PaymentNotImported'})
    expect(f.internalizeAction).toHaveBeenCalledOnce()
    expect(f.ack).not.toHaveBeenCalled()
  })
})

  it('does not report a credit on a network changed during the write even if local credit is visible',async()=>{
    const f=fixture(notice(one));const client=f.create();const [payment]=await client.listIncomingPayments(host)
    const perform=f.internalizeAction.getMockImplementation()!
    f.internalizeAction.mockImplementationOnce(async args=>{const result=await perform(args); f.wallet.getNetwork.mockResolvedValue({network:'mainnet'});return result})
    await expect(receivePayment(client,payment,{storage:f.storage,isCurrent:()=>true})).rejects.toThrow()
    expect(f.internalizeAction).toHaveBeenCalledOnce()
    expect(f.ack).not.toHaveBeenCalled()
    expect(f.credits.size).toBe(1)
  })
