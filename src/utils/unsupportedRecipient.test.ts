import { describe, expect, it } from 'vitest'
import { unsupportedRecipient } from './unsupportedRecipient'

describe('private transfer codes never become directory names', () => {
  it.each([
    ['epic-unsafe:2', 'EPIC'], ['EPIC:2', 'EPIC'],
    ['https://getmetanet.com/epic#epic-unsafe%3A2', 'EPIC'],
    ['1color-ttn:1:never-transmit', '1Color'],
    ['{"format":"1color-ttn-v1","beef":"never-transmit"}', '1Color'],
    ['PreviousEPIC-unsafe:2', 'EPIC'],
    ['Alice{"format":"1color-ttn-v1","beef":"never-transmit"}', '1Color'],
    ['https://example.org/#never-transmit', 'Receive link'],
    ['Alice https://example.org/#never-transmit', 'Receive link'],
    ['{"private":"never-transmit"}', 'Receive link'],
    ['a'.repeat(257), 'Receive link']
  ])('rejects an unsupported envelope without echoing its contents', (value, kind) => {
    const notice = unsupportedRecipient(value)
    expect(notice).toContain(kind)
    expect(notice).not.toContain('never-transmit')
  })
  it.each(['Alice', '02' + 'ab'.repeat(32), 'peerpay:1:valid-route',
    'peerpay:' + '02' + 'ab'.repeat(32) + '?url=https://messagebox.babbage.systems&network=main'])('preserves normal recipient entry', value => {
    expect(unsupportedRecipient(value)).toBeUndefined()
  })
})
