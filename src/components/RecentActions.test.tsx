import { createContext } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material/styles'
import { describe, expect, it, vi } from 'vitest'
import type { WalletAction, WalletActionOutput } from '@bsv/sdk'
import RecentActions from './RecentActions'
import { WalletContext } from '../WalletContext'

vi.mock('../WalletContext', () => ({ WalletContext: createContext({}) }))

const change = { basket: 'default', spendable: true, outputIndex: 0, satoshis: 31 } as WalletActionOutput
const incoming = {
  txid: 'ff'.repeat(32), isOutgoing: false, description: 'Payment received', satoshis: 31,
  status: 'unproven', version: 1, lockTime: 0,
} as WalletAction
const outgoing = { ...incoming, txid: 'ab'.repeat(32), isOutgoing: true, description: 'Payment sent', satoshis: -31 }
function render(appActions: WalletAction[], error?: string) {
  const markup = renderToStaticMarkup(<ThemeProvider theme={createTheme()}>
    <WalletContext.Provider value={{ network: 'teratestnet', settings: { currency: '' } } as never}>
      <RecentActions appActions={appActions} loading={false} error={error} onLoadMore={vi.fn()} onRefresh={vi.fn()} />
    </WalletContext.Provider>
  </ThemeProvider>)
  return markup.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<\/?[^>]+>/g, ' ').replace(/\s+/g, ' ')
}

describe('wallet activity status and recovery', () => {
  it.each(['unproven', 'completed'] as const)('shows submission and supported credits separately for %s', status => {
    const activity = render([{ ...outgoing, status }, { ...incoming, outputs: [change], status }])
    expect(activity).toContain('Outgoing payment Submitted -31 test sats')
    expect(activity).toContain('Incoming payment Credited +31 test sats')
    expect(activity).toContain('Check with them before paying again')
    expect(activity).not.toMatch(/pending|awaiting|payment sent|delivered|failed/i)
    expect(render([{ ...incoming, outputs: [{ ...change, spendable: false }], status }])).toContain('Credited')
  })

  it('does not confuse a wallet record with a credit', () => {
    for (const outputs of [undefined, [], [{ ...change, basket: 'other' }], [{ ...change, satoshis: 30 }],
      [{ ...change, satoshis: 21 }, { ...change, satoshis: 10 }]]) {
      const activity = render([{ ...incoming, outputs }])
      expect(activity).toContain('Check receipt')
      expect(activity).toContain('Open Payments → Receive')
      expect(activity).not.toMatch(/credited|payment received|\+31/i)
    }
  })

  it('keeps the safe next step visible when the wallet cannot establish the outcome', () => {
    const activity = render([{ ...outgoing, status: 'failed', description: 'Payment failed' }])
    expect(activity).toContain('Failed')
    expect(activity).toContain('Check its record and the recipient before trying another payment.')
    expect(activity).not.toMatch(/submitted|payment sent/i)
    expect(render([{ ...outgoing, status: 'sending' }])).toContain('Sending')
    expect(render([{ ...outgoing, txid: '' }])).toContain('Check status')
    expect(render([outgoing], 'Showing older activity')).toContain('Showing older activity')
    expect(render([], 'Try Refresh')).not.toContain('No activity')
    expect(render([])).toContain('No activity')
  })
})
