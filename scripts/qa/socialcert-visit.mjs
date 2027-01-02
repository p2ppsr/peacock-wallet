// Exercise the real grouped prompt and published Toolbox. The staging manifest
// and wallet responses are fixtures. No service, keys, funds or emails are used.
import { AuthFetch, Utils } from '@bsv/sdk';
import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { VisitPermissionsManager } from '../../src/socialCertVisit.ts';
import { reviewFundedPermissionChanges } from '../../src/permissionFeeConsent.ts';
import { WalletContext } from '../../src/WalletContext.tsx';
import { UserContext } from '../../src/UserContext.tsx';
import { AppThemeProvider } from '../../src/components/Theme.tsx';
import GroupPermissionHandler from '../../src/components/GroupPermissionHandler/index.tsx';

const site = 'staging.socialcert.net';
const issuer = '020428e6d072b132242b4c12e7a59b812af13beee3008c092d1234366e1b241103';
const groupPermissions = {
  protocolPermissions: [
    { protocolID: [1, 'identity key retrieval'], description: 'Wallet identity' },
    { protocolID: [2, 'server hmac'], counterparty: 'self', description: 'Wallet connection' },
    { protocolID: [2, 'auth message signature'], counterparty: issuer, description: 'Verify messages' }
  ],
  basketAccess: [], certificateAccess: []
};

export async function runSocialCertVisitQA() {
  const checks = [];
  const check = (ok, message) => { if (!ok) throw Error(message); checks.push(message); };
  const host = document.body.appendChild(document.createElement('main'));
  const root = createRoot(host);
  let group, groups = 0, singles = 0, payments = 0, saves = 0, identities = 0, signatures = 0, actions = 0;
  const manager = new VisitPermissionsManager({
    async getPublicKey() { identities++; return { publicKey: issuer }; },
    async createHmac() { return { hmac: new Array(32).fill(2) }; },
    async verifyHmac() { return { valid: true }; },
    async createSignature() { signatures++; return { signature: [1] }; },
    async verifySignature() { return { valid: true }; },
    async createAction() { actions++; throw Error('A visit cannot fund an action'); }
  }, 'wallet.internal', {
    differentiatePrivilegedOperations: true, seekGroupedPermission: true,
    seekProtocolPermissionsForHMAC: false, seekSpendingPermissions: true
  }, 'ttn');
  manager.findProtocolToken = manager.findSpendingToken = async () => undefined;
  manager.fetchManifestPermissions = async () => ({ groupPermissions: structuredClone(groupPermissions) });
  reviewFundedPermissionChanges(manager, async () => { saves++; throw Error('Unexpected saved access'); });
  const render = (profile = 'original') => {
    const wallet = {
      settings: { theme: { mode: innerWidth < 600 ? 'light' : 'dark' } },
      environment: { chain: 'ttn' }, activeProfile: { id: profile, identityKey: profile },
      managers: { permissionsManager: manager },
      groupPermissionRequests: group ? [group] : [],
      advanceGroupQueue: id => { if (group?.requestID === id) { group = undefined; render(); } }
    };
    root.render(h(WalletContext.Provider, { value: wallet },
      h(UserContext.Provider, { value: { groupPermissionModalOpen: !!group } },
        h(AppThemeProvider, null, h(GroupPermissionHandler)))));
  };
  manager.bindCallback('onProtocolPermissionRequested', async ({ requestID }) => {
    singles++;
    await manager.denyPermission(requestID);
  });
  manager.bindCallback('onSpendingAuthorizationRequested', async ({ requestID }) => {
    payments++;
    await manager.denyPermission(requestID);
  });
  manager.bindCallback('onGroupedPermissionRequested', async request => {
    groups++;
    const offer = manager.socialCertOffer(request.requestID, request.originator, request.permissions);
    if (!offer) return manager.denyGroupedPermission(request.requestID);
    group = { ...request, permissionsManager: manager, visitKind: 'socialcert', allowFreeVisit: offer };
    render();
  });

  const dialog = () => document.querySelector('[role="dialog"]');
  const button = label => [...dialog().querySelectorAll('button')].find(b => b.textContent === label);
  const wait = async (test, message) => {
    const end = performance.now() + 5000;
    while (performance.now() < end) { if (test()) return; await new Promise(requestAnimationFrame); }
    throw Error(message);
  };
  const close = () => wait(() => !dialog(), 'Decision closes the dialog');
  const open = async () => {
    const title = 'Connect to SocialCert?';
    await wait(() => {
      if (!dialog()?.textContent.includes(title)) return false;
      for (let node = dialog(); node; node = node.parentElement) {
        if (Number(getComputedStyle(node).opacity) < 0.999) return false;
      }
      return true;
    }, 'Expected ' + title);
    check(document.getElementById(dialog().getAttribute('aria-labelledby'))?.textContent.includes(title),
      'The dialog has the visible title as its accessible name');
    const copy = document.getElementById(dialog().getAttribute('aria-describedby'))?.textContent;
    check(copy?.includes(site) && copy.includes('Use your wallet identity to verify your email.') &&
      copy.includes('Free for 5 minutes. Saving or paying needs approval.'),
      'The site, email verification, duration and separate approvals are explained');
    check(dialog().scrollWidth <= dialog().clientWidth + 1 && dialog().querySelectorAll('button').length === 2,
      'The dialog fits and offers only two decisions');
    for (const label of ['Don’t allow', 'Allow this visit']) {
      const target = button(label);
      const box = target?.getBoundingClientRect();
      check(box && !target.disabled && box.width >= 44 && box.height >= 44 && box.top >= 0 &&
        box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth &&
        target.scrollWidth <= target.clientWidth + 1, label + ' fits and is reachable');
    }
  };
  async function outcome(operation) {
    let timer;
    try {
      return await Promise.race([operation.catch(error => error.code ?? error.message), new Promise(resolve => {
        timer = setTimeout(() => resolve('Caller did not settle'), 10000);
      })]);
    } finally { clearTimeout(timer); }
  }
  const connect = () => outcome(manager.getPublicKey({ identityKey: true }, site));
  try {
    let request = connect();
    await open();
    await globalThis.observeSocialCert('free');
    button('Don’t allow').click();
    check(await request === 'ERR_PERMISSION_DENIED' && !identities && !singles,
      'Decline denies identity access without another prompt');
    await close();

    request = connect();
    await open();
    render('another');
    await wait(() => button('Close'), 'A profile switch ends the pending request');
    check(!button('Allow this visit') && dialog().querySelector('[role="alert"]')?.textContent.includes('wallet changed'),
      'A profile change is announced and disables approval');
    await globalThis.observeSocialCert('changed');
    button('Close').click();
    check(await request === 'ERR_PERMISSION_DENIED' && !identities, 'The original identity stayed private');
    await close();

    document.documentElement.style.fontSize = '200%';
    request = connect();
    await open();
    button('Don’t allow').focus();
    await globalThis.socialCertKey('Tab');
    check(document.activeElement === button('Allow this visit'), 'Keyboard moves from decline to allow');
    await wait(() => parseFloat(getComputedStyle(document.activeElement).outlineWidth) >= 2,
      'The focused approval button must have a visible outline');
    await globalThis.observeSocialCert('free-large');
    await globalThis.socialCertKey('Enter');
    check((await request).publicKey === issuer && identities === 1, 'Allow completes the original request');
    await close();

    const hmac = { protocolID: [2, 'server hmac'], counterparty: 'self', keyID: 'a'.repeat(16), data: new Array(16).fill(97) };
    const proof = await outcome(manager.createHmac(hmac, site));
    check((await outcome(manager.verifyHmac({ ...hmac, ...proof }, site))).valid, 'The wallet connection reuses the visit');
    const client = new AuthFetch(manager);
    const signature = { protocolID: [2, 'auth message signature'], counterparty: issuer,
      keyID: [32, 48].map(size => Utils.toBase64(new Array(size).fill(4))).join(' ') };
    const attemptId = '1653af41-9358-427e-80ea-1d7bab7e7f12';
    for (const [path, body] of [
      ['/handleEmailVerification', { email: 'qa@example.org', funcAction: 'sendEmail' }],
      ['/handleEmailVerification', { verifyEmail: 'qa@example.org', funcAction: 'verifyCode', verificationCode: '123456', attemptId }],
      ['/terraCertificateReceipt', { attemptId }]
    ]) {
      check((await connect()).publicKey === issuer, 'The existing visit covers identity for ' + path);
      const url = new URL('https://staging-backend.socialcert.net' + path);
      const frame = await client.serializeRequest('POST', { 'content-type': 'application/json' }, JSON.stringify(body), url, new Array(32).fill(1));
      check((await outcome(manager.createSignature({ ...signature, data: frame.toArray() }, site))).signature &&
        (await outcome(manager.verifySignature({ ...signature, data: [1], signature: new Array(70).fill(2) }, site))).valid,
        'The issuer request and response use the same visit for ' + path);
    }
    check(groups === 3 && !singles && identities === 4 && signatures === 3 && !payments && !saves && !actions,
      'One accepted visit covers email, verification and receipt without individual prompts, payment or saving access');
    check(await outcome(manager.acquireCertificate({ type: 'test' }, site)) === 'ERR_PERMISSION_DENIED' &&
      singles === 1 && !saves, 'Saving a certificate needs separate approval and respects its denial');
    check(await outcome(manager.ensureSpendingAuthorization({ originator: site, satoshis: 1 })) === 'ERR_PERMISSION_DENIED' &&
      payments === 1 && !saves && !actions, 'A later charge still requires a separate decision and respects its denial');
    manager.clearVisits();
    check(await connect() === 'ERR_PERMISSION_DENIED' && identities === 4,
      'Clearing visits prevents further access through the previous consent');
    return { passed: checks.length, checks, groups, singles, identities, signatures, payments, saves, actions };
  } finally {
    document.documentElement.style.fontSize = '';
    root.unmount();
    host.remove();
  }
}
