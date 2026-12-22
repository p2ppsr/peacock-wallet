import { createContext } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material/styles'
import { describe, expect, it, vi } from 'vitest'
import type { WalletActionInput, WalletActionOutput } from '@bsv/sdk'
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
