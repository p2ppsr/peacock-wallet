/** A private transfer envelope is not a name or evidence of a recipient. */
export function unsupportedRecipient(value: string): string | undefined {
  if (/epic(?:-unsafe)?(?::|%3a)|https?:\/\/getmetanet\.com\/epic(?:[/?#]|$)/i.test(value)) {
    return 'This wallet can’t verify EPIC codes. Open the original in an EPIC wallet.'
  }
  if (/1color(?:-ttn)?(?::|%3a)|"format"\s*:\s*"1color-ttn-/i.test(value)) {
    return 'Keep your 1Color transfer private. Open it in a compatible wallet.'
  }
  // Existing PeerPay links have their own network/host/amount validation and
  // never enter directory search. Their allowed service URL is not a name.
  if (/^peerpay:/i.test(value)) return undefined
  if (value.length > 256 || /https?:|^[[{]|[\r\n]/i.test(value)) {
    return 'Enter a wallet name or use the recipient’s Receive link or identity key.'
  }
  return undefined
}
