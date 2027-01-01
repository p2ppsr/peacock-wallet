import { renderToStaticMarkup } from 'react-dom/server'
import { createTheme, ThemeProvider } from '@mui/material/styles'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, expect, it, vi } from 'vitest'
import PrivacyDiagnosticsSettings, { PEACOCK_PRIVACY_POLICY_URL } from './PrivacyDiagnosticsSettings'

const preference = vi.hoisted(() => ({ enabled: false }))
vi.mock('../diagnostics', () => ({
  DIAGNOSTICS_PREFERENCE_EVENT: 'fixture-diagnostics-preference',
  getDiagnosticsEnabled: () => preference.enabled,
  setDiagnosticsEnabled: (enabled: boolean) => enabled
}))

beforeEach(() => { preference.enabled = false })
const render = () => renderToStaticMarkup(<MemoryRouter><ThemeProvider theme={createTheme()}><PrivacyDiagnosticsSettings /></ThemeProvider></MemoryRouter>)

it('shows an unchecked optional choice with accurate disclosure and a reachable policy', () => {
  const markup = render()
  const text = markup.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<\/?[^>]+>/g, ' ').replace(/\s+/g, ' ')
  const input = markup.match(/<input[^>]+type="checkbox"[^>]*>/)?.[0]
  expect(input).toBeDefined()
  expect(input).not.toContain('checked=')
  expect(input).toContain('aria-describedby=')
  expect(text).toContain('Share diagnostics and crash reports')
  expect(text).toContain('optional and off until you turn it on')
  expect(text).toContain('A random installation ID links reports from this device.')
  expect(text).toContain('This is not anonymous')
  expect(text).toContain('IP address')
  expect(text).toContain('does not remove reports already sent')
  expect(text).toContain('send feedback separately')
  expect(PEACOCK_PRIVACY_POLICY_URL).toBe('https://getmetanet.com/privacy')
  expect(markup).toContain(`href="${PEACOCK_PRIVACY_POLICY_URL}"`)
  expect(markup).toContain('href="/dashboard/feedback"')
  expect(markup).not.toContain('Send anonymous diagnostics')
})
it('reflects an existing accepted opt-in without asking again', () => {
  preference.enabled = true
  const markup = render()
  expect(markup.match(/<input[^>]+type="checkbox"[^>]*>/)?.[0]).toContain('checked=')
})
