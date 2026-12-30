import { createContext, ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { WalletContext } from '../../WalletContext'
import SpendingAuthorizationHandler from './index'

vi.mock('../../WalletContext', () => ({ WalletContext: createContext({}) }))
vi.mock('../../UserContext', () => ({ UserContext: createContext({ spendingAuthorizationModalOpen: true }) }))
vi.mock('../CustomDialog', () => ({ default: ({ children }: { children: ReactNode }) => <>{children}</> }))

function prompt(authorizationAmount: number, lineItems: { type: string, satoshis: number }[]) {
  const request = { authorizationAmount, lineItems, requestID: 'debit', originator: 'app.example', description: 'Article' }
  const wallet = { settings: {}, managers: {}, environment: { chain: 'ttn' }, spendingRequests: [request] }
  return renderToStaticMarkup(<WalletContext.Provider value={wallet as never}>
    <SpendingAuthorizationHandler />
  </WalletContext.Provider>)
}

describe('one-time spend review', () => {
  it('uses the requested net debit whether or not a breakdown is available', () => {
    // Caller-provided inputs and outputs have positive line amounts. Only the net is requested.
    const details = [{ type: 'input', satoshis: 100 }, { type: 'output', satoshis: 130 }, { type: 'fee', satoshis: 2 }]
    for (const lines of [details, []]) {
      const html = prompt(32, lines)
      expect(html).toContain('32 test sats')
      expect(html).not.toContain('232 test sats')
      expect(html).not.toContain('spending-prompt-allow-up-to')
    }
  })

  it('cannot approve a malformed wallet request', () => {
    const html = prompt(1.5, [])
    expect(html).toContain('Amount unavailable')
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="spending-prompt-spend"/)
  })
})
