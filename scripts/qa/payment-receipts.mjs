// Real PaymentList rendering with disposable notices and controlled callbacks.
// No wallet, relay, signing, or broadcast is used.
import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { LockingScript, PrivateKey, Transaction, UnlockingScript } from '@bsv/sdk';
import { PaymentList } from '../../src/pages/Dashboard/Transfer/index.tsx';
import { PaymentNotImported, receivePayment } from '../../src/pages/Dashboard/Transfer/peerPayAcceptance.ts';
import { readReceiptAttempts, verifyReceiptAttempt } from '../../src/pages/Dashboard/Transfer/receiptAttempts.ts';

export async function runPaymentReceiptQA(report = () => {}, observe = async () => {}) {
  const checks = [];
  const check = (condition, message) => {
    if (!condition) throw new Error(message);
    checks.push(message);
    report('PASS: ' + message);
  };
  const host = document.body.appendChild(document.createElement('main'));
  host.style.maxWidth = '1100px';
  const root = createRoot(host);
  let acceptCalls = 0;
  let refreshCalls = 0;
  const source = new Transaction();
  const script = LockingScript.fromHex('51');
  source.addOutput({ lockingScript: script, satoshis: 60 });
  const tx = new Transaction();
  tx.addInput({
    sourceTransaction: source,
    sourceOutputIndex: 0,
    unlockingScript: new UnlockingScript([]),
  });
  tx.addOutput({ lockingScript: script, satoshis: 25 });
  tx.addOutput({ lockingScript: script, satoshis: 25 });
  const payment = {
    messageId: 'reviewed',
    sender: PrivateKey.fromHex('02').toPublicKey().toString(),
    token: {
      amount: 25,
      outputIndex: 1,
      transaction: tx.toAtomicBEEF(),
      customInstructions: { derivationPrefix: 'cHJlZml4', derivationSuffix: 'c3VmZml4' },
    },
  };
  const refreshed = { ...payment, messageId: 'updated-proof', token: { ...payment.token } };
  const accept = () =>
    [...host.querySelectorAll('button')].find((button) =>
      /^Accept /.test(button.getAttribute('aria-label') || '')
    );
  async function waitFor(read, message) {
    const until = performance.now() + 5000;
    while (performance.now() < until) {
      const value = read();
      if (value) return value;
      await new Promise(requestAnimationFrame);
    }
    throw new Error(message || 'Expected the last receipt result to become visible');
  }
  let current = {};
  function render(changes, key = 'receipt') {
    current = {
      payments: [payment],
      credited: [],
      unchecked: [],
      onRefresh: async () => {
        refreshCalls++;
      },
      onAccept: async () => {
        acceptCalls++;
        return 'received';
      },
      peerPay: {},
      onCheckReceipt: async () => false,
      loading: false,
      identityClient: null,
      chain: 'ttn',
      walletRecordReady: true,
      receiptOwner: PrivateKey.fromHex('03').toPublicKey().toString(),
      unavailable: false,
      onSendBack() {},
      ...current,
      ...changes,
    };
    root.render(h(PaymentList, { ...current, key }));
  }
  try {
    let preflightAvailable = false;
    let preflightCommitted = false;
    let preflightAccepts = 0;
    const owner = PrivateKey.fromHex('03').toPublicKey().toString();
    const preflightCredit = {
      userId: 4, txid: tx.id('hex'), vout: 1, satoshis: 25, senderIdentityKey: payment.sender,
      ...payment.token.customInstructions,
    };
    const preflightClient = { acceptPayment: async () => { preflightAccepts++; preflightCommitted = true; return { paymentResult: { accepted: true } }; } };
    const preflightInbox = {
      storage: {
        getAuth: async () => ({ userId: 4, identityKey: owner }),
        findOutputs: async () => { if (!preflightAvailable) throw Error('Storage unavailable'); return preflightCommitted ? [preflightCredit] : []; },
      },
      isCurrent: () => true,
    };
    render({
      onAccept: candidate => receivePayment(preflightClient, candidate, preflightInbox),
      onRefresh: async () => { refreshCalls++; },
    }, 'preflight-unavailable');
    (await waitFor(accept)).click();
    await waitFor(() => host.textContent.includes('Payment needs another review.'));
    check(preflightAccepts === 0 && readReceiptAttempts(localStorage, owner, 'ttn').length === 0 && !host.textContent.includes('Couldn’t confirm receipt'),
      'a failed storage preflight clears the attempt without claiming an import');
    preflightAvailable = true;
    render({ payments: [payment] }, 'preflight-restored');
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const restoredAccept = await waitFor(() => accept() && !accept().disabled && accept());
    check(!host.textContent.includes('Couldn’t confirm receipt'), 'restored storage after remount offers the original payment for review');
    restoredAccept.click();
    await waitFor(() => host.textContent.includes('Received 25 test sats'));
    check(preflightAccepts === 1 && readReceiptAttempts(localStorage, owner, 'ttn').length === 0,
      'the recovered original imports once after explicit review');
    await observe(host);
    render({
      onAccept: async () => {
        acceptCalls++;
        throw new PaymentNotImported('The payment changed. Refresh your inbox.');
      },
      onRefresh: async () => {
        refreshCalls++;
        render({ payments: [refreshed] });
      },
    });
    (await waitFor(accept)).click();
    await waitFor(() => host.textContent.includes('Payment needs another review.'));
    check(
      !!accept() && !accept().disabled,
      'a changed notice before import leaves the refreshed same output available for review'
    );
    check(
      !host.textContent.includes('Couldn’t confirm receipt'),
      'a definite pre-import stop does not claim an uncertain wallet write'
    );
    await observe(host);
    const result = host.querySelector('[role="status"]');
    check(
      !!result && result.getBoundingClientRect().width <= host.getBoundingClientRect().width + 1,
      'the updated-payment advice is announced and wraps inside the list'
    );
    const button = accept();
    check(
      button.getBoundingClientRect().height >= 44,
      'the refreshed accept action retains its touch target'
    );
    render({
      onAccept: async () => {
        acceptCalls++;
        return 'received';
      },
    });
    await new Promise(requestAnimationFrame);
    button.focus();
    check(document.activeElement === button, 'keyboard focus reaches the refreshed review action');
    button.click();
    await waitFor(() => host.textContent.includes('Received 25 test sats'));
    check(
      !host.textContent.includes('Payment needs another review.') && !accept(),
      'success clears the stale advice and removes the received output action'
    );
    check(acceptCalls === 2, 'only the explicitly reviewed retry reaches the accept callback');

    render(
      {
        payments: [payment],
        credited: [],
        onAccept: async () => {
          acceptCalls++;
          throw Error('Response lost');
        },
        onRefresh: async () => {
          refreshCalls++;
          render({ payments: [refreshed] }, 'uncertain');
        },
      },
      'uncertain'
    );
    (await waitFor(accept)).click();
    await waitFor(() => host.textContent.includes('Couldn’t confirm receipt'));
    check(
      !accept(),
      'an uncertain wallet write stays protected when the same output is redelivered'
    );
    const beforeRemount = acceptCalls;
    render({ payments: [refreshed] }, 'same-profile-storage-refresh');
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    check(!accept() && host.textContent.includes('Couldn’t confirm receipt'), 'same-owner storage refresh retains the unresolved receipt');
    render({ receiptOwner: PrivateKey.fromHex('04').toPublicKey().toString(), payments: [] }, 'other-profile');
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    check(!host.textContent.includes('Couldn’t confirm receipt'), 'another profile cannot see the unresolved receipt');
    render({ receiptOwner: PrivateKey.fromHex('03').toPublicKey().toString(), payments: [refreshed] }, 'returned-profile');
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    check(!accept() && host.textContent.includes('Couldn’t confirm receipt') && acceptCalls === beforeRemount, 'returning to the original profile retains protection without another import');
    const other = {
      ...payment,
      messageId: 'another-output',
      token: { ...payment.token, outputIndex: 0 },
    };
    render(
      {
        payments: [refreshed, other],
        onAccept: async () => {
          acceptCalls++;
          throw new PaymentNotImported();
        },
        onRefresh: async () => {
          refreshCalls++;
        },
      },
      'returned-profile'
    );
    const second = await waitFor(accept);
    second.click();
    await waitFor(() => host.textContent.includes('Payment needs another review.'));
    check(
      host.textContent.includes('Couldn’t confirm receipt'),
      'reviewing another payment preserves the earlier uncertain outcome'
    );
    check(
      host.querySelectorAll('button[aria-label^="Accept "]').length === 1,
      'an unrelated retry cannot expose the unresolved original output'
    );
    render({ payments: [], credited: [refreshed] }, 'returned-profile');
    await waitFor(() => !host.textContent.includes('Couldn’t confirm receipt'));
    check(
      host.textContent.includes('already received 25 test sats'),
      'an independently verified credit clears the earlier uncertainty'
    );
    check(!accept(), 'verified credit does not offer another import');

    let localRows = [];
    let storageChecks = 0;
    const storage = {
      getAuth: async () => ({ userId: 4, identityKey: owner }),
      findOutputs: async () => { storageChecks++; return localRows; },
    };
    render({
      payments: [payment], credited: [],
      onAccept: async () => { acceptCalls++; throw Error('Receipt response lost after relay removal'); },
      onRefresh: async () => { refreshCalls++; render({ payments: [] }, 'relay-removed'); },
      onCheckReceipt: attempt => verifyReceiptAttempt({ storage, isCurrent: () => true }, owner, attempt),
    }, 'relay-removed');
    (await waitFor(() => accept() && !accept().disabled && accept())).click();
    await waitFor(() => host.textContent.includes('Couldn’t confirm receipt'));
    render({ payments: [] }, 'relay-removed-reloaded');
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await waitFor(() => host.textContent.includes('Couldn’t confirm receipt'));
    const checkRecord = () => [...host.querySelectorAll('button')].find(button => button.textContent === 'Check wallet record');
    const beforeCheck = acceptCalls;
    (await waitFor(() => checkRecord() && !checkRecord().disabled && checkRecord())).click();
    await waitFor(() => host.textContent.includes('Not yet verified'));
    check(!!checkRecord() && !accept() && readReceiptAttempts(localStorage, owner, 'ttn').length === 1,
      'an empty relay after reload retains the original check while its local credit is absent');
    const credit = {
      userId: 4, txid: tx.id('hex'), vout: 1, satoshis: 25, senderIdentityKey: payment.sender,
      ...payment.token.customInstructions, spendable: false,
    };
    localRows = [{ ...credit, satoshis: 26 }];
    (await waitFor(() => checkRecord() && !checkRecord().disabled && checkRecord())).click();
    await waitFor(() => host.textContent.includes('Couldn’t verify the original payment'));
    check(readReceiptAttempts(localStorage, owner, 'ttn').length === 1 && !accept(),
      'a mismatched local credit leaves the original payment protected');
    localRows = [credit];
    (await waitFor(() => checkRecord() && !checkRecord().disabled && checkRecord())).click();
    await waitFor(() => host.textContent.includes('No money moved this time.'));
    check(!checkRecord() && !host.textContent.includes('Couldn’t confirm receipt') && !host.textContent.includes('No incoming payments yet.') &&
      readReceiptAttempts(localStorage, owner, 'ttn').length === 0,
      'a delayed original local credit clears uncertainty and announces receipt without an empty-state contradiction');
    check(acceptCalls === beforeCheck && storageChecks === 3,
      'checking a removed relay notice reads storage only without another import or acknowledgement');
    render({ payments: [refreshed] }, 'relay-removed-reloaded');
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    check(!accept(), 'a matching relay redelivery stays non-actionable after the original receipt check');
    await observe(host);

    const beforeUnavailable = acceptCalls;
    render({ payments: [payment], credited: [], onRefresh: async () => { refreshCalls++; }, receiptStore: {
      length: 0, key() { return null; }, getItem() { return null; }, removeItem() {}, setItem() { throw Error('Full'); }
    } }, 'unavailable-receipt-store');
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    (await waitFor(() => accept() && !accept().disabled && accept())).click();
    await waitFor(() => host.textContent.includes('No import was started.'));
    check(acceptCalls === beforeUnavailable, 'an unavailable receipt journal stops before wallet import');
    let finish;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    render(
      {
        payments: [payment],
        credited: [],
        receiptStore: localStorage,
        onAccept: async () => {
          acceptCalls++;
          return await pending;
        },
        onRefresh: async () => {
          refreshCalls++;
        },
      },
      'pending'
    );
    const first = await waitFor(() => accept() && !accept().disabled && accept());
    const before = acceptCalls;
    first.click();
    first.click();
    await waitFor(() => host.textContent.includes('Receiving…'));
    check(acceptCalls === before + 1, 'a rapid second click cannot start another receipt write');
    finish('received');
    await waitFor(() => host.textContent.includes('Received 25 test sats'));
    check(
      refreshCalls === 9,
      'receipt outcomes refresh the owning inbox after each checked operation'
    );
    return { passed: checks.length, checks, acceptCalls, refreshCalls };
  } finally {
    root.unmount();
    host.remove();
  }
}
