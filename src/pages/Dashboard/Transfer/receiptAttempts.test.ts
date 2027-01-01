import { describe, it, expect, vi } from 'vitest'
import { clearWalletSessionStorage, prepareWalletEnvironmentSwitch, savedPaymentStoragePrefix } from '../../../config'
import { readReceiptAttempts, rememberReceiptAttempt, forgetReceiptAttempt, verifyReceiptAttempt } from './receiptAttempts'
const owner = '02'+'11'.repeat(32), sender='03'+'22'.repeat(32), output='ab'.repeat(32)+'.1'
function fixture() {
  const values = new Map<string,string>()
  return { getItem:(key:string)=>values.get(key)??null, setItem:(key:string,value:string)=>{values.set(key,value)},removeItem:(key:string)=>{values.delete(key)}, key:(index:number)=>[...values.keys()][index]??null, get length(){return values.size} }
}
describe('receipt attempts retained across a view restart',()=>{
  it('scopes every unresolved outpoint to its original owner and chain',()=>{
    const store=fixture(),row={version:1 as const,sender,output,amount:25}
    rememberReceiptAttempt(store,owner,'ttn',row)
    expect(readReceiptAttempts(store,owner,'ttn')).toEqual([row])
    expect(readReceiptAttempts(store,sender,'ttn')).toEqual([])
    expect(readReceiptAttempts(store,owner,'main')).toEqual([])
    expect(()=>rememberReceiptAttempt(store,owner,'ttn',row)).toThrow(/original receipt/)
    const other={...row,output:'cd'.repeat(32)+'.0'}
    rememberReceiptAttempt(store,owner,'ttn',other)
    forgetReceiptAttempt(store,owner,'ttn',output)
    expect(readReceiptAttempts(store,owner,'ttn')).toEqual([other])
  })
  it('rejects unavailable or corrupted journal data before another mutation',()=>{
    const store=fixture(),row={version:1 as const,sender,output,amount:25}
    expect(()=>rememberReceiptAttempt({...store,setItem(){throw Error('Full')}},owner,'ttn',row)).toThrow(/No import was started/)
    expect(()=>rememberReceiptAttempt({...store,setItem(){}},owner,'ttn',row)).toThrow(/No import was started/)
    rememberReceiptAttempt(store,owner,'ttn',row)
    store.setItem(store.key(0)!,JSON.stringify({...row,amount:0}))
    expect(()=>readReceiptAttempts(store,owner,'ttn')).toThrow(/saved receipt/)
  })
})

describe('read-only verification of an unresolved original receipt', () => {
  const attempt = { version: 1 as const, sender, output, amount: 25, derivationPrefix: 'cHJlZml4', derivationSuffix: 'c3VmZml4' }
  const credit = { userId: 7, txid: 'ab'.repeat(32), vout: 1, satoshis: 25, senderIdentityKey: sender, derivationPrefix: attempt.derivationPrefix, derivationSuffix: attempt.derivationSuffix, spendable: false }
  function inboxFixture(initial: Record<string, unknown>[] = [credit]) {
    let rows = initial
    const getAuth = vi.fn(async () => ({ userId: 7, identityKey: owner }))
    const findOutputs = vi.fn(async () => rows)
    const isCurrent = vi.fn(() => true)
    return {
      inbox: { storage: { getAuth, findOutputs } as unknown as Parameters<typeof verifyReceiptAttempt>[0]['storage'], isCurrent },
      getAuth, findOutputs, isCurrent, setRows(value: Record<string, unknown>[]) { rows = value }
    }
  }

  it('resolves a delayed local credit without a relay notice, import, ACK, or spending action', async () => {
    const fixture = inboxFixture([])
    expect(await verifyReceiptAttempt(fixture.inbox, owner, attempt)).toBe(false)
    fixture.setRows([credit])
    expect(await verifyReceiptAttempt(fixture.inbox, owner.toUpperCase(), attempt)).toBe(true)
    expect(fixture.findOutputs).toHaveBeenLastCalledWith({
      partial: { userId: 7, txid: 'ab'.repeat(32), vout: 1 },
      txStatus: ['completed', 'unproven'], noScript: true, paged: { limit: 2 }
    })
    expect(Object.keys(fixture.inbox.storage).sort()).toEqual(['findOutputs', 'getAuth'])
    // A received output may already be spent. Receipt verification does not require a spendable balance.
    expect(credit.spendable).toBe(false)
  })

  it.each([
    ['userId', 8], ['txid', 'cd'.repeat(32)], ['vout', 0], ['satoshis', 26],
    ['senderIdentityKey', owner], ['derivationPrefix', 'wrong'], ['derivationSuffix', 'wrong']
  ])('preserves uncertainty when the stored credit has a mismatched %s', async (field, value) => {
    const fixture = inboxFixture([{ ...credit, [field]: value }])
    await expect(verifyReceiptAttempt(fixture.inbox, owner, attempt)).rejects.toThrow()
  })

  it('does not accept ambiguous or malformed storage rows', async () => {
    for (const rows of [[credit, credit], [{}]]) {
      const fixture = inboxFixture(rows)
      await expect(verifyReceiptAttempt(fixture.inbox, owner, attempt)).rejects.toThrow()
    }
  })

  it('rejects a different authenticated identity or owner before the read', async () => {
    const identityChanged = inboxFixture()
    identityChanged.getAuth.mockResolvedValue({ userId: 7, identityKey: sender })
    await expect(verifyReceiptAttempt(identityChanged.inbox, owner, attempt)).rejects.toThrow()
    expect(identityChanged.findOutputs).not.toHaveBeenCalled()
    const ownerInvalid = inboxFixture()
    ownerInvalid.getAuth.mockResolvedValue({ userId: 0, identityKey: owner })
    await expect(verifyReceiptAttempt(ownerInvalid.inbox, owner, attempt)).rejects.toThrow()
    expect(ownerInvalid.findOutputs).not.toHaveBeenCalled()
  })

  it('rejects a wallet or authenticated owner change while the local read is pending', async () => {
    const ownerChanged = inboxFixture()
    ownerChanged.getAuth.mockResolvedValueOnce({ userId: 7, identityKey: owner }).mockResolvedValue({ userId: 8, identityKey: owner })
    await expect(verifyReceiptAttempt(ownerChanged.inbox, owner, attempt)).rejects.toThrow()
    const selectionChanged = inboxFixture()
    selectionChanged.findOutputs.mockImplementation(async () => { selectionChanged.isCurrent.mockReturnValue(false); return [credit] })
    await expect(verifyReceiptAttempt(selectionChanged.inbox, owner, attempt)).rejects.toThrow()
  })

  it('retains legacy markers without deriving a receipt from incomplete metadata', async () => {
    const legacyInbox = inboxFixture()
    const legacy = { version: 1 as const, sender, output, amount: 25 }
    expect(await verifyReceiptAttempt(legacyInbox.inbox, owner, legacy)).toBe(false)
    expect(legacyInbox.findOutputs).not.toHaveBeenCalled()
    const store = fixture()
    rememberReceiptAttempt(store, owner, 'ttn', legacy)
    expect(readReceiptAttempts(store, owner, 'ttn')).toEqual([legacy])
  })
})


describe('receipt recovery survives session cleanup', () => {
  const row = { version: 1 as const, sender, output, amount: 25, derivationPrefix: 'cHJlZml4', derivationSuffix: 'c3VmZml4' }
  const other = { ...row, output: 'cd'.repeat(32) + '.0', amount: 50 }
  const credit = { userId: 7, txid: 'ab'.repeat(32), vout: 1, satoshis: 25, senderIdentityKey: sender, derivationPrefix: row.derivationPrefix, derivationSuffix: row.derivationSuffix, spendable: false }

  it.each(['environment-switch', 'mainnet-logout', 'teratestnet-logout'] as const)('retains an uncertain original after %s and verifies it read-only after remount', async cleanup => {
    const store = fixture()
    rememberReceiptAttempt(store, owner, 'ttn', row)
    rememberReceiptAttempt(store, owner, 'main', other)
    rememberReceiptAttempt(store, sender, 'ttn', other)
    const outgoing = savedPaymentStoragePrefix(owner, 'ttn') + 'original'
    store.setItem(outgoing, 'signed-original')
    if (cleanup === 'environment-switch') {
      prepareWalletEnvironmentSwitch('mainnet', store)
      prepareWalletEnvironmentSwitch('teratestnet', store)
    } else {
      clearWalletSessionStorage(store, cleanup === 'mainnet-logout' ? 'mainnet' : 'teratestnet')
    }
    // A fresh view only sees its own chain and receiving identity.
    expect(readReceiptAttempts(store, owner, 'ttn')).toEqual([row])
    expect(readReceiptAttempts(store, owner, 'main')).toEqual([other])
    expect(readReceiptAttempts(store, sender, 'ttn')).toEqual([other])
    expect(readReceiptAttempts(store, sender, 'main')).toEqual([])
    expect(store.getItem(outgoing)).toBe('signed-original')
    const storage = {
      getAuth: vi.fn(async () => ({ userId: 7, identityKey: owner })),
      findOutputs: vi.fn(async () => [credit]),
      internalizeAction: vi.fn(), createAction: vi.fn(), signAction: vi.fn()
    }
    const recovered = readReceiptAttempts(store, owner, 'ttn')[0]
    expect(await verifyReceiptAttempt({ storage: storage as unknown as Parameters<typeof verifyReceiptAttempt>[0]['storage'], isCurrent: () => true }, owner, recovered)).toBe(true)
    forgetReceiptAttempt(store, owner, 'ttn', recovered.output)
    expect(readReceiptAttempts(store, owner, 'ttn')).toEqual([])
    expect(readReceiptAttempts(store, owner, 'main')).toEqual([other])
    expect(readReceiptAttempts(store, sender, 'ttn')).toEqual([other])
    expect(storage.internalizeAction).not.toHaveBeenCalled()
    expect(storage.createAction).not.toHaveBeenCalled()
    expect(storage.signAction).not.toHaveBeenCalled()
  })
})
