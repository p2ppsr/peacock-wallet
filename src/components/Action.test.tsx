import { createContext } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material/styles'
import { describe, expect, it, vi } from 'vitest'
import type { WalletAction, WalletActionInput, WalletActionOutput } from '@bsv/sdk'
import AmountDisplay from './AmountDisplay'
import Action from './Action'
import { WalletContext } from '../WalletContext'

vi.mock('../WalletContext', () => ({ WalletContext: createContext({}) }))

describe('wallet history amounts', () => {
  it.each([true, false])('shows test funds and leaves the network fee unknown for wallet projections (%s)', hasInput => {
    // A wallet-visible subset of the complete 600-in, 100 + 499-out transaction.
    const inputs = hasInput ? [{ sourceSatoshis: 600 } as WalletActionInput] : []
    const outputs = [{ satoshis: 100 } as WalletActionOutput]
    const markup = renderToStaticMarkup(<ThemeProvider theme={createTheme()}>
      <WalletContext.Provider value={{ network: 'teratestnet', settings: { currency: 'USD' } } as never}>
        <Action txid={'21'.repeat(32)} amount={100} description="Payment received" inputs={inputs} outputs={outputs} isExpanded />
      </WalletContext.Provider>
    </ThemeProvider>)
    const plain = markup.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<\/?[^>]+>/g, ' ').replace(/\s+/g, ' ')
    expect(markup).toContain('aria-label="Copy transaction ID"')
    expect(plain).toContain('21'.repeat(32))
    expect(plain).toContain('+100 test sats')
    expect(plain).toContain('Network fee unavailable from this wallet record.')
    expect(plain).not.toContain('500')
    expect(plain).not.toContain('Total Input')
    expect(plain).not.toContain('Total Output')
  })
})

describe('amounts inside an existing control', () => {
  it.each([
    ['teratestnet', 'USD', -42, '-42 test sats'],
    ['teratestnet', '', 0, '0 test sats'],
    ['teratestnet', 'USD', 10, '+10 test sats'],
    ['teratestnet', '', null, 'Unavailable'],
    ['teratestnet', '', '', 'Unavailable'],
    ['teratestnet', '', 1.25, 'Unavailable'],
    ['mainnet', '', 3, '...'],
  ] as const)('renders %s (%s) %s as plain text', (network, currency, amount, expected) => {
    const result = renderToStaticMarkup(<ThemeProvider theme={createTheme()}>
      <WalletContext.Provider value={{ network, settings: { currency } } as never}>
        <button><AmountDisplay showPlus readOnly>{amount}</AmountDisplay></button>
      </WalletContext.Provider>
    </ThemeProvider>)
    expect(result).toContain(expected)
    expect(result.match(/<button/g)).toHaveLength(1)
  })
})


describe('recorded payment lifecycle outcomes', () => {
  const output = { basket: 'default', spendable: true, outputIndex: 0, satoshis: 31 } as WalletActionOutput
  function renderStatus(status: WalletAction['status'], isOutgoing: boolean) {
    const markup = renderToStaticMarkup(<ThemeProvider theme={createTheme()}>
      <WalletContext.Provider value={{ network: 'teratestnet', settings: { currency: '' } } as never}>
        <Action txid={'ab'.repeat(32)} amount={isOutgoing ? -31 : 31} description="Payment received"
          outputs={[output]} status={status} isOutgoing={isOutgoing} isExpanded />
      </WalletContext.Provider>
    </ThemeProvider>)
    return markup.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<\/?[^>]+>/g, ' ').replace(/\s+/g, ' ')
  }
  it.each([
    ['failed', 'Failed', 'Check its record and the recipient before trying another payment.'],
    ['unprocessed', 'Processing', 'Refresh activity to check the original transaction. Don’t send again.'],
    ['nosend', 'Held by wallet', 'Saved without sending.'],
    ['unsigned', 'Unsigned', 'This record has no signature.'],
    ['nonfinal', 'Not final', 'The original transaction is not ready to send.'],
    ['sending', 'Sending', 'Your wallet is submitting the original transaction.'],
  ] as const)('shows %s before a projected incoming credit or outgoing delivery', (status, label, advice) => {
    for (const outgoing of [false, true]) {
      const text = renderStatus(status, outgoing)
      expect(text).toContain(label)
      expect(text.toLowerCase()).toContain(advice.toLowerCase())
      expect(text).not.toMatch(/Credited|Submitted|Check receipt|Open Payments|\+31/)
    }
  })
  it.each(['unproven', 'completed'] as const)('keeps %s submission distinct from recipient acceptance', status => {
    expect(renderStatus(status, true)).toContain('Submitted')
    expect(renderStatus(status, true)).toContain('doesn’t show whether the recipient accepted')
    expect(renderStatus(status, true)).not.toMatch(/Delivered|Confirmed|Wait for/)
    expect(renderStatus(status, false)).toContain('Credited +31 test sats')
  })
})
