# BRC-229 encrypted content permission module

Peacock uses ECPM 0.3.1 and the published Wallet Toolbox
Client permission manager. Ordinary requests use the wallet's protocol grant
for the application, feature and counterparty. The wallet checks the grant
again for every operation. Calls that disallow prompts can only use a grant
the wallet already recognizes. This mode has no private ECPM grant cache, so
revoking the host grant takes effect on the next call. Peacock does not support
protected-key unlocking and rejects those requests before showing an impossible
approval. There is no fallback to an ordinary key.

Restart sessions with incompatible 0.1.x point masks before applying or
removing masks. Both sides should use the same protocol version. The ECPM
integration checks the wallet's own grant on every operation.

Run `npm run test:ecpm` to exercise the installed SDK, Toolbox and ECPM
packages together without a network or wallet funds.

The app can declare the canonical feature scope and its transcript protocol in a
BRC-116 group or counterparty approval. Those grants do not authorize payments.
Action-label permissions distinguish adding labels from reading labeled wallet
history; older broad grants are still shown as applying and reading.

The ordinary browser checks include long feature labels, large text, denial and
closing prompts, and a module request whose approval resumes after logout.
