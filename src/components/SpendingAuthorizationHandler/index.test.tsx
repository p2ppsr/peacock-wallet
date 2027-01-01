import type { WalletInterface } from '@bsv/sdk'
import { WalletPermissionsManager } from '@bsv/wallet-toolbox-client'
import { requestSpendingLimit } from '../../spendingLimitRequest'
import { createContext, ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { WalletContext } from '../../WalletContext'
import SpendingAuthorizationHandler from './index'

vi.mock('../../WalletContext', () => ({ WalletContext: createContext({}) }))
vi.mock('../../UserContext', () => ({ UserContext: createContext({ spendingAuthorizationModalOpen: true }) }))
vi.mock('../CustomDialog', () => ({ default: ({ children }: { children: ReactNode }) => <>{children}</> }))

function prompt(authorizationAmount: number, lineItems: { type: string, satoshis: number }[], description = 'Article', permissionsManager?: WalletPermissionsManager) {
  const request = { authorizationAmount, lineItems, requestID: 'debit', originator: 'app.example', description }
  const wallet = { settings: {}, managers: { permissionsManager }, environment: { chain: 'ttn' }, spendingRequests: [request] }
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

  it.each(['Create a spending limit', 'Increase spending limit'])(
    'keeps a payment described as "%s" a one-time request with or without line items',
    description => {
      for (const lines of [[{ type: 'output', satoshis: 32 }], []]) {
        const html = prompt(32, lines, description)
        expect(html).toContain('Requested this time')
        expect(html).toContain('32 test sats')
        expect(html).toContain('Allow once')
        expect(html).not.toContain('spending-prompt-set-limit')
        expect(html).not.toContain('spending-prompt-approve-increase')
      }
    }
  )

  it('cannot approve a malformed wallet request', () => {
    const html = prompt(1.5, [])
    expect(html).toContain('Amount unavailable')
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="spending-prompt-spend"/)
  })
})

describe('Manage App monthly limits', () => {
  it.each([['create', 'Set limit'], ['increase', 'Raise limit']] as const)(
    'recognizes only the active %s request through the published Toolbox callback',
    async (action, label) => {
      const manager = new WalletPermissionsManager({} as WalletInterface, 'admin.example', {
        spendingAuthorizationMode: 'alwaysPrompt'
      })
      let editor = '', copy = '', reopened = () => ''
      manager.bindCallback('onSpendingAuthorizationRequested', async request => {
        const { satoshis, lineItems } = request.spending
        try {
          reopened = () => prompt(satoshis, lineItems, request.reason, manager)
          editor = reopened()
          copy = prompt(satoshis, [...lineItems], request.reason, manager)
        } finally {
          await manager.denyPermission(request.requestID)
        }
      })
      await expect(requestSpendingLimit(manager, 'app.example', 32, action)).rejects.toMatchObject({
        code: 'ERR_PERMISSION_DENIED'
      })
      expect(editor).toContain(label)
      expect(editor).not.toContain('spending-prompt-spend')
      expect(copy).toContain('Allow once')
      expect(reopened()).toContain('Allow once')
    }
  )
})
