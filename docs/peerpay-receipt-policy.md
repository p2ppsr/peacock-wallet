# Receiving PeerPay payments in a restricted browser harness

A successful inbox lookup does not establish that a payment can settle.
In an isolated browser test, blocking all transaction submission routes
caused the wallet toolbox to request review on the first acceptance attempt.
The inbox message stayed unacknowledged. With a simulated miner response for
the submitted transaction, the same test credited one output on the first
attempt. This observation concerns restricted clients. Peacock's desktop
configuration does not impose this browser policy.

## Applying the helper

For a mainnet test harness using the default MessageBox host, import
`receiptSources` and `permitsReceipt` from
`scripts/qa/receipt-policy.mjs`. Append `receiptSources` to the receiving
page's existing CSP connect-src directive. Retain the existing MessageBox
and proof verification rules. Keep the status-only page unchanged.

Use the following check in the harness request interceptor before its
default deny rule. The harness owns the flag. Set it only for an explicitly
selected, validated receipt and reset it in a finally block after acceptance.

```js
if (permitsReceipt(accepting, request.method(), request.url())) {
  const response = await route.fetch({ maxRedirects: 0 })
  if (response.status() >= 300 && response.status() < 400) return route.abort()
  return route.fulfill({ response })
}
```

The helper filters destinations and methods only. It cannot authenticate
a payment or distinguish the contents of signed transactions. Use it with
a trusted client, keep SDK verification enabled, and never grant a general
send capability through the receipt flow. Review endpoints on SDK upgrades.

Run `npm test -- scripts/qa/receipt-policy.test.mjs` offline. For integration
testing, intercept submissions locally, match the submitted transaction ID
to the synthetic incoming payment before simulating success, and check for
one credit and one acknowledgement. Check the balance again after reopening.
