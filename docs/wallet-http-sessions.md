# Profile-bound JSON wallet sessions

Ordinary BRC-100 JSON calls and the binary bridge keep their existing behavior.
Apps that need a payment to stay with the profile reviewed by the user can
negotiate the optional `brc100-wallet-session-v1` JSON extension.

Send `POST /walletSession` with the expected compressed identity key and network:

```json
{
  "protocol": "brc100-wallet-session-v1",
  "identityKey": "<compressed public identity key>",
  "network": "mainnet"
}
```

The response repeats the protocol, identity and network, and adds a 64-character
lowercase hexadecimal `sessionToken` and an `expiresAt` epoch timestamp in
milliseconds. Send the token in `X-BSV-Wallet-Session` on subsequent JSON calls.
A session preserves normal permission checks; it does not grant access or spending
permission. The provider captures a concrete permission manager and its underlying
wallet, rather than selecting a profile again when a request runs.

Browser sessions belong to the exact URL origin, including scheme and non-default
port. Native clients can continue using a valid `Originator` header without an
`Origin` header; those sessions have a separate native origin scope. Reserved
wallet administrator originators remain unavailable to external clients.

A session admits new calls for five minutes without renewal. A call admitted
before expiry may finish on the same captured wallet, including after a permission
prompt. Profile changes, logout, restore, wallet replacement or cancelled setup
invalidate that capture and are checked again before the permission layer enters
the concrete wallet. An expired or changed session returns HTTP 409 with
`WALLET_SESSION_CHANGED`. Reconnect and review the payment again; do not silently
fall back to an unscoped request. HTTP 404/405 indicate an unsupported extension.

The bridge captures a handshake or scoped call before its work queue and scheduler
yield. This prevents a late profile switch from authorizing a different wallet.
JSON session support requires an SDK release exporting `WalletSessionRegistry`.
Source tests can qualify a pinned candidate SDK before its publication, but that
is not native or signed-build qualification.
