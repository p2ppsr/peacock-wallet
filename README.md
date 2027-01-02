# Peacock Wallet

> Secure identity + payments wallet for the BSV ecosystem, built with Tauri and React. This project is open for contributors who want to improve the wallet experience, security, and developer tooling.

Peacock is named for the handicap principle: a signal is credible when it is costly to fake. The product applies that idea to verified identity, explicit permission grants, and payments users can review before committing. The feather-and-eye mark represents visible, inspectable trust rather than decoration alone.

![Peacock Wallet screenshot](./screen.png)

**[Website and signed downloads](https://userwallet.getmetanet.com/)** · **[Latest release](https://github.com/p2ppsr/peacock-wallet/releases/latest)**

## Why this project exists
- Offer a trustworthy BSV wallet that speaks modern protocols (BRC-100, Wallet Wire) and handles identity, permissions, and simple recovery by design.
- Provide an approachable codebase for contributors: Tauri for native, Vite + React + MUI on the frontend, Rust for the glue.
- Make it easy for app developers to integrate—JSON API over TCP/3321 today, Wallet Wire on TCP/3301 coming up.

## Quick start (5 minutes)
1) **Prereqs:** Node 18+, Rust toolchain, Tauri CLI (`npm i -g @tauri-apps/cli` if needed).  
2) **Install:** `npm i`  
3) **Run dev:** `npm run tauri dev`  
4) **Log in:** Generate or paste your private key or seed phrase. Simple as that.  
5) **Build prod:** `npm run build` (frontend) or `npm run tauri build` (native bundle).

If you hit macOS build issues for Rollup, install `npm i -g @rollup/rollup-darwin-x64`.

To use browser apps that connect to `https://localhost:2121` on a Mac, open
**Peacock Wallet → Connect browser apps securely…** and review the certificate
request from macOS. You can use the wallet without setting up browser access.
If you choose Quit during authorization, finish or cancel the macOS request
and Peacock will quit automatically.

To inspect an existing trust decision, open **Keychain Access → login →
Certificates** and select **User Wallet Localhost**. In the certificate’s
details, compare its SHA-256 fingerprint with the one printed by this command:

```sh
openssl x509 -in "$HOME/Library/Application Support/app.user.wallet/certificates/metanet-localhost.pem" -noout -fingerprint -sha256
```

For the matching certificate, expand **Trust**, set **Secure Sockets Layer
(SSL)** to **Always Trust**, then close the window and confirm macOS’s
authorization prompt. Retry the connection in the browser. [Apple’s Keychain Access guide](https://support.apple.com/guide/keychain-access/change-the-trust-settings-of-a-certificate-kyca11871/mac)

## Project map
- `src/` — React app (routes under `pages`, shared UI under `components`, theme in `components/Theme.tsx`, context in `WalletContext.tsx` and `UserContext.tsx`).
- `src-tauri/` — Tauri host, TLS helper, updater, and native integrations.
- `public/` — Static assets for the Vite app.
- `scripts/` — Dev helpers (toolbox links, versioning).
- `docs/` — Static docs site.
- `binaries-site/frontend/` — Product marketing site, signed downloads, release metadata, and privacy-bounded UserCom measurement, deployed with CARS by the release workflow.
- CI/CD with GitHub Actions.

## Development workflow
- **Type check & lint:** `npm run lint`
- **Frontend build:** `npm run build`
- **Marketing site checks:** `npm run test:marketing-site`
- **Native run:** `npm run tauri dev`
- **Native build:** `npm run tauri build`
- **Format:** `npm run format`

## Network environments

Peacock defaults to mainnet. Users can select **Mainnet** or **TerraTestNet** from the
unlock screen or under **Settings → Advanced Settings → Network & services**. Switching
profiles reloads Peacock, keeps local unlock state isolated by network, and clears cached
wallet views plus pending app connections before the new network starts.

App history shows the recorded wallet change. The available inputs and outputs
can be incomplete, so history reports the network fee as unavailable. TerraTestNet
amounts use test sats even when you choose a local currency.

When a send is interrupted, open **Payments → Send → Saved payments** on the
same device, with the original wallet and network. **Retry delivery** sends the
original saved transaction through its relay. **Check wallet record** looks up
the original transaction if the wallet did not return a complete receipt.
The Send form shows what the recipient gets. The built-in wallet also shows
the total it will deduct with the network and storage fees before signing.
Review temporarily reserves funds. Cancel releases the reservation after the
wallet confirms it was removed. Other signers show a variable-fee notice.
TerraTestNet accepts whole test sats without loading exchange rates.

On Mainnet, choose **Payments → Receive → Copy payment link** and share it
with the sender. A sender can paste a supported link or use an identity with
one verified inbox. If routing cannot be confirmed, Peacock asks for the link
before creating a payment. TerraTestNet always uses its own inbox.

Keep private EPIC and 1Color codes out of recipient searches. If you paste
one into **Send**, Peacock clears the recipient and amount before any
directory lookup. Use a wallet that supports that code to open it. To send
a separate payment in Peacock, ask the recipient for their name, identity
key or Mainnet payment link.

Choose **Accept** to receive funds. To send money back, first verify receipt
and choose **Review sending it back**. This opens a new payment to the original
sender. Check the amount and fees before approving. Cancelling the new payment
keeps the funds you received.

If a notice reappears after a connection drops, **Accept** checks the built-in
wallet for the original payment, even if you have spent it. An **already
received** message means your balance did not change again. If receipt is
unconfirmed, check Activity before retrying or asking the sender for help.

Developers can seed the initial profile with `VITE_WALLET_ENVIRONMENT`; a user's saved
selection takes precedence on later starts:

```sh
VITE_WALLET_ENVIRONMENT=teratestnet npm run tauri dev
VITE_WALLET_ENVIRONMENT=teratestnet npm run tauri build
```

Supported values are `mainnet` and `teratestnet` (with `main`, `ttn`, and `terratestnet`
accepted as aliases). The TerraTestNet profile uses:

- wallet chain `ttn` and the SDK's isolated `teratestnet` SHIP/SLAP roots;
- `https://staging-storage.babbage.systems` for wallet storage;
- `https://staging-chaintracks.babbage.systems` for CORS-safe Atomic BEEF proof validation;
- `https://arcade-v2-ttn-us-1.bsvblockchain.tech` for transaction broadcasting;
- `https://staging-messagebox.babbage.systems` for Message Box and PeerPay;
- the same `teratestnet` resolver for registry, identity, and UHRP lookups.

Staging WAB and staging CARS applications connect to Peacock through its normal wallet bridge;
they are not wallet backend endpoints and therefore do not require Peacock-side host settings.
TerraTestNet development funds are available from `https://faucet-ttn.bsvblockchain.tech/`.

## How to contribute
We love thoughtful contributions. A great PR usually:
1) Opens an issue (or comments on one) describing the change and risk areas.  
2) Keeps scope tight (one concern per PR).  
3) Includes tests or manual test notes.  
4) Documents any config/env changes.  
5) Screenshots for UI tweaks.

Please file bugs with clear repro steps and platform info. For security-related findings, contact us privately first.

### Design & UX
- Stick to the Peacock Wallet palette and typography (see `components/Theme.tsx`).
- Prefer accessible components and keyboard-friendly interactions.
- Add concise comments only where logic isn’t obvious.

### Code style
- TypeScript strictness: favor explicit types for public APIs.
- Avoid silent catches; surface actionable errors to the UI/toast where relevant.
- Keep modules cohesive; extract helpers over adding one-off inline lambdas.

## Support & questions
- Open a GitHub issue for bugs or feature requests.
- For wallet behavior questions, include logs and platform (macOS/Windows/Linux) plus steps to reproduce.

## Roadmap ahead
- Wallet Wire support on TCP/3301
- Better permissions that don't annoy users
- Consider the ability to port / log-in with WAB-based accounts.

## License

The license for the code in this repository is the Open BSV License.

### 0.9.1: existing wallet history compatibility

This patch includes published `@bsv/sdk` 2.8.4. Existing action histories may
contain empty descriptions on generated change or empty unassigned baskets;
these values now pass result validation without rewriting stored records.
BRC100 calls, wire bytes, permissions and BRC-38/39 recovery behavior are
unchanged. New-action input validation and transaction/script/value checks
remain in force.

### 0.9.2: authenticated payment compatibility

This patch includes published `@bsv/sdk` 2.8.5, which increases HTTP client
header capacity fourfold and allows valid larger payment proofs within the
aggregate transport budget. BRC100 calls, wallet records, permissions and
BRC-38/39 recovery formats remain unchanged. No account migration is needed.

### 0.9.3: BRC-29 payment acceptance

This patch uses published SDK 2.8.6 to derive the recipient-owned BRC-29 child
key when accepting PeerPay payments and refunds. Valid payments are accepted
without weakening wrong-recipient rejection. BRC100 calls, wallet records,
permissions and BRC-38/39 recovery formats remain compatible; no account
migration is required.

### 0.9.4: binary createAction response compatibility

This patch consumes Wallet Toolbox Client 2.14.1 so internal exact-spend
metadata no longer causes an error after creating or signing an application
transaction. Service charges and spending permissions remain enforced. BRC100
apps, wallet data, BRC-38/39 files and account recovery require no migration.
Check wallet activity before repeating a creation that reported an error on an
older version: the transaction may already have completed. The regression tests
exercise completed and partial actions through the real binary codec without
spending funds, and verify that denial still aborts before signing.

### 0.9.5: identity lookup and wallet compatibility

This release uses published SDK 2.8.7, Wallet Toolbox Client 2.14.2 and
Message Box Client 2.5.4. It includes corrected identity lookup matching and
retains the BRC-29 payment/refund and binary createAction response fixes.
BRC100 calls, wallet permissions, account snapshots and BRC-38/39 recovery
formats remain compatible; no application or account migration is required.
Identity searches use complete public-name/username tokens or a named field;
language-specific stemming remains unsupported.

## UMP and faucet release 0.9.8

This candidate pins Toolbox Client 2.14.6, SDK 3.1.0 and Message Box Client
2.6.0. It includes confirmed UMP update lineage and pin continuity, plus
locally authorized storage fee outputs for faucet redemption. Providers need
Overlay 2.6.4 or later together with a retained-history lookup selector.
The refresh preserves wallet data and BRC100 interfaces. The lock also uses
source-map-js 1.2.2 to repair its high-severity indexed source-map advisory
without changing its existing compatible range. The existing release workflow
publishes signed installers after source, security and native validation. Mainnet and TerraTestNet frontend configurations
are checked separately before release.

## Release qualification

Follow the [Windows release qualification procedure](./docs/windows-release.md) to stage installers, review QA, sign the approved bytes, and promote the verified multi-platform release.

### Available balance, app access and restored data

**Available to spend** shows funds the current wallet can use now. An open payment request can temporarily reserve funds. Check Activity and the requesting app before repeating a payment.

**Allow once** releases the current matching requests without saving an access token. **Ask each time** leaves access decisions to the individual requests. To carry access or a monthly limit with the wallet, choose **Save for future requests…** and review the possible transaction and storage fees. The current wallet API cannot quote the exact charge in advance. Manage App shows saved permissions; **Pause on this device** stops new requests from that site across every profile and network in this wallet installation. Its portable permissions stay available on other devices.

In PaperTrade, choose **Allow this visit** to let the site recognize your
profile and check which pages you can read. Access lasts up to five minutes
and is free. Every purchase still requires a separate payment review, even
if you saved a monthly limit in an earlier version. If access changes or
you switch wallets, open PaperTrade again and review the new request.

Restoring a separate BRC-38 or encrypted BRC-39 copy preserves the original file. Before using it as the main wallet, the app reconciles available managed outputs against recorded transaction inputs and reads the balance from the restored storage. If they disagree, keep the current wallet active, synchronize the original wallet and export a fresh copy.

The payment review binds the sending wallet, network, recipient, and amount. Changing them requires a new review. Reopening the app requires a fresh payment confirmation.
