import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { PaymentList } from './index'
import { rememberReceiptAttempt } from './receiptAttempts'

vi.mock('../../../WalletContext', async () => ({ WalletContext: (await import('react')).createContext({}) }))
const owner = '02' + '11'.repeat(32)
const attempt = { version: 1 as const, sender: '03' + '22'.repeat(32), output: 'ab'.repeat(32) + '.1', amount: 25,
  derivationPrefix: 'cHJlZml4', derivationSuffix: 'c3VmZml4' }
function store() {
  const values = new Map<string, string>()
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) }, key: (index: number) => [...values.keys()][index] ?? null, get length() { return values.size } } as Storage
}
it.each([{ loading: false, unavailable: true }, { loading: true, unavailable: false }])(
  'keeps read-only recovery available with relay state %j after remount', state => {
    const receiptStore = store()
    rememberReceiptAttempt(receiptStore, owner, 'ttn', attempt)
    const html = renderToStaticMarkup(<PaymentList {...state} receiptStore={receiptStore} receiptOwner={owner} walletRecordReady
      payments={[]} credited={[]} unchecked={[]} onRefresh={async () => {}} onAccept={async () => 'received'}
      onCheckReceipt={async () => true} peerPay={null} identityClient={null} chain="ttn" onSendBack={() => {}} />)
    const button = html.match(/<button[^>]*>Check wallet record<\/button>/)?.[0]
    expect(button).toBeDefined()
    expect(button).not.toContain('disabled')
    expect(html).toContain('25 test sats')
  }
)
it('disables recovery when the authenticated wallet record is not ready', () => {
  const receiptStore = store()
  rememberReceiptAttempt(receiptStore, owner, 'ttn', attempt)
  const html = renderToStaticMarkup(<PaymentList loading={false} unavailable={false} receiptStore={receiptStore} receiptOwner={owner} walletRecordReady={false}
    payments={[]} credited={[]} unchecked={[]} onRefresh={async () => {}} onAccept={async () => 'received'}
    onCheckReceipt={async () => true} peerPay={null} identityClient={null} chain="ttn" onSendBack={() => {}} />)
  expect(html.match(/<button[^>]*>Check wallet record<\/button>/)?.[0]).toContain('disabled')
})

it('shows incomplete originals without an empty-inbox claim or an import action', () => {
  const html = renderToStaticMarkup(<PaymentList needsDetails={1} moreAvailable receiptStore={store()} receiptOwner={owner} walletRecordReady
    payments={[]} credited={[]} unchecked={[]} onRefresh={async () => {}} onAccept={async () => 'received'}
    onCheckReceipt={async () => true} peerPay={null} identityClient={null} chain="ttn" onSendBack={() => {}}
    loading={false} unavailable={false} />)
  expect(html).toContain('Payment needs details')
  expect(html).toContain('Don’t ask them to pay again.')
  expect(html).toContain('More payments are available than this view can show.')
  expect(html).not.toContain('No incoming payments yet.')
  expect(html).not.toMatch(/aria-label="Accept/)
})
