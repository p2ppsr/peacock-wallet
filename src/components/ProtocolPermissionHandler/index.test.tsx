import { createContext } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import ProtocolPermissionHandler from './index'
import { WalletContext } from '../../WalletContext'
import { UserContext } from '../../UserContext'

vi.mock('../../WalletContext', () => ({ WalletContext: createContext({}) }))
vi.mock('../../UserContext', () => ({ UserContext: createContext({}) }))
vi.mock('../../utils/clientFactories', () => ({ getRegistryClient: (): undefined => undefined }))
vi.mock('../CounterpartyChip', () => ({ default: (): null => null }))
vi.mock('../CustomDialog/index', () => ({ default: ({ title, children }: { title: string; children: React.ReactNode }) => <section><h1>{title}</h1>{children}</section> }))

function renderProtocol(protocolID: string) {
  const html = renderToStaticMarkup(<WalletContext.Provider value={{
    managers: {}, settings: {}, network: 'testnet', protocolRequests: [{
      requestID: 'synthetic', originator: 'builder.example', protocolID, protocolSecurityLevel: 1,
      description: 'An unrelated registry description must not change the permission scope.'
    }], advanceProtocolQueue() {}
  } as never}><UserContext.Provider value={{ protocolAccessModalOpen: true } as never}>
    <ProtocolPermissionHandler />
  </UserContext.Provider></WalletContext.Provider>)
  return html.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<\/?[^>]+>/g, ' ').replace(/\s+/g, ' ')
}

it('leads with the canonical ECPM feature and separates payment approval', () => {
  const text = renderProtocol('p ecpm shared board')
  expect(text).toContain('Use data masking')
  expect(text).toContain('shared board')
  expect(text).toContain('This grants no payment permission.')
  expect(text).toContain('Allow once')
  expect(text).toContain('Save for future requests')
  expect(text).not.toContain('An unrelated registry description')
})
it.each([
  ['admin label apply invoices', 'Add transaction labels', 'does not allow reading wallet history'],
  ['admin label list invoices', 'Read labeled history', 'matching activity from other apps'],
  ['action label invoices', 'Label access: apply and read', 'both operations']
])('shows the exact label permission %s', (protocol, title, consequence) => {
  const text = renderProtocol(protocol)
  expect(text).toContain(title)
  expect(text).toContain(consequence)
  expect(text).not.toContain('An unrelated registry description')
})
