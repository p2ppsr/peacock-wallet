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

## Ordinary validation

`npm run test:wallet-browser` starts a temporary loopback Vite server and runs the
real React provider with the installed SDK, Toolbox wallet, permission manager
and a disposable IndexedDB wallet. A retired primary-location queue must drain
on logout without a restore or another write, preserve recovery journals, and
reopen through a fresh manager. It also exercises independent receipt recovery
through a guarded permission layer, both completion orders for a stalled inbox
refresh, and recorded activity states with expandable recovery advice. The probes
use controlled services and empty test wallets. External
requests are blocked; these checks do not qualify funded or signed native builds.

Spending-limit refreshes retain their original app, profile, network and permission
manager across delays and reads. Switching context cancels the older display and
mutation continuation; a completed revocation cannot refresh or dismiss a newer
app view. The mounted `spending-scope` probe exercises those transitions without
funds, and `interrupted-logout` covers a retired storage queue followed by reopen.

Incoming payment review uses bounded public inbox pages. Unreadable entries stay
at their original relay and appear as “Payment needs details”; refreshing only
reads them again. A missing transaction dependency never authorizes an import or
another payment. A relay-provided acknowledgement revision is forwarded unchanged,
so a newer notice reusing the original ID cannot be deleted by an older receipt.

CI runs Chromium and WebKit after `npm ci`, without an SDK source alias. A missing
session export or lifecycle failure fails the ordinary validation job. Locally,
`WALLET_QA_BROWSERS=chromium,webkit` selects both engines and `WALLET_QA_OUTPUT`
retains a compact JSON result. An installed local Playwright module may be selected
with `WALLET_QA_PLAYWRIGHT_MODULE` to reuse cached browser capacity; CI uses the
locked dependency directly. Every browser context, temporary cache and server is
closed after success or failure.

The candidate staging workflow calls the same complete validation workflow for
its exact commit before preparing or signing any candidate. Production promotion
remains a separate action after signed-artifact qualification.
