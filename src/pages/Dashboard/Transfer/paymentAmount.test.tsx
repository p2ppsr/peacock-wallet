import { renderToStaticMarkup } from 'react-dom/server'
import { StaticRouter } from 'react-router-dom'
import { expect, it, vi } from 'vitest'
import { resolveWalletEnvironment } from '../../../config'
import { WalletContext } from '../../../WalletContext'
import Transfer from './index'

vi.mock('../../../WalletContext', async () => {
  const { createContext } = await import('react')
  return { WalletContext: createContext({}) }
})

it.each([['ttn', 'test sats'], ['main', 'sats']] as const)('keeps the %s payment unit on a wrapping label tied to the amount input', (chain, unit) => {
  const wallet = { environment: resolveWalletEnvironment(chain), settings: {}, clients: {} }
  const html = renderToStaticMarkup(
    <StaticRouter location="/dashboard/payments">
      <WalletContext.Provider value={wallet as never}>
        <Transfer />
      </WalletContext.Provider>
    </StaticRouter>
  )
  const label = html.match(/<label [^>]*for="([^"]+)"[^>]*>Amount \(([^)]+)\)<\/label>/)
  expect(label?.[2]).toBe(unit)
  const inputs = [...html.matchAll(/<input [^>]*id="([^"]+)"[^>]*>/g)]
  expect(inputs.map(input => input[1])).toContain(label?.[1])
  expect(html).toMatch(/@container[^{]*\{[^{}]*MuiInputLabel-root\{[^{}]*white-space:normal/)
})
