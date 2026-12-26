// Exact submission URLs used by the wallet toolbox for incoming BEEF settlement.
const submissions = [
  'https://arc.gorillapool.io/v1/tx',
  'https://arc.taal.com/v1/tx',
  'https://api.bitails.io/tx/broadcast/multi',
  'https://api.whatsonchain.com/v1/bsv/main/tx/raw'
]
export const acknowledgement = 'https://messagebox.babbage.systems/acknowledgeMessage'
export const receiptSources = submissions.join(' ')
export function permitsReceipt(active, method, url) {
  return active && method === 'POST' && (url === acknowledgement || submissions.includes(url))
}
