// Real React route with disposable profile metadata. No wallet operations or network.
import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { WalletContext } from '../../src/WalletContext.tsx';
import Transfer from '../../src/pages/Dashboard/Transfer/index.tsx';
import { PaymentInbox } from '../../src/pages/Dashboard/Transfer/paymentInbox.ts';
import { resolveWalletEnvironment } from '../../src/config.ts';

export async function checkPaymentDraftRefresh(check) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const identityA = '02' + '11'.repeat(32);
  const identityB = '03' + '22'.repeat(32);
  const recipient = '02' + '33'.repeat(32);
  const overrides = ['initializeConnection', 'listenForLivePayments', 'disconnectWebSocket'];
  const original = overrides.map((name) => PaymentInbox.prototype[name]);
  for (const name of overrides) PaymentInbox.prototype[name] = async () => {};
  let resolveIdentity;
  let paused = false;
  const wallet = {
    getPublicKey: async () =>
      paused
        ? await new Promise((resolve) => {
            resolveIdentity = resolve;
          })
        : { publicKey: identityA },
  };
  const permissionsManager = { underlying: wallet };
  let value = {
    managers: { permissionsManager, storageManager: {} },
    activeProfile: { identityKey: identityA },
    adminOriginator: 'disposable-draft-qa',
    settings: {},
    clients: {},
    environment: resolveWalletEnvironment('ttn'),
  };
  const wait = async (predicate) => {
    const end = performance.now() + 5000;
    while (performance.now() < end) {
      if (predicate()) return;
      await new Promise(requestAnimationFrame);
    }
    throw new Error('The transfer did not reach the expected draft state.');
  };
  const render = () =>
    root.render(
      h(
        MemoryRouter,
        { initialEntries: ['/dashboard/payments'] },
        h(WalletContext.Provider, { value }, h(Transfer))
      )
    );
  const inputs = () => {
    const recipient = [...host.querySelectorAll('label')].find(label => label.textContent === 'Recipient')?.control;
    const amount = [...host.querySelectorAll('input')].find(
      (input) => input.getAttribute('inputmode') === 'numeric'
    );
    return { recipient, amount };
  };
  const button = () =>
    [...host.querySelectorAll('button')].find((item) => item.textContent === 'Review and send');
  const enter = (input, text) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  try {
    render();
    await wait(() => inputs().recipient && inputs().amount && button());
    await new Promise((resolve) => setTimeout(resolve, 100));
    enter(inputs().recipient, recipient);
    enter(inputs().amount, '123');
    await wait(() => !button().disabled);
    button().click();
    await wait(() => document.querySelector('[role="dialog"]'));
    paused = true;
    value = { ...value, managers: { ...value.managers, storageManager: {} } };
    render();
    await wait(() => resolveIdentity);
    await wait(() => !document.querySelector('[role="dialog"]'));
    check(
      inputs().recipient.value === recipient && inputs().amount.value === '123',
      'same-profile storage refresh preserves the recipient and amount'
    );
    check(button().disabled, 'a storage refresh suspends sending while identity is checked');
    resolveIdentity({ publicKey: identityA });
    paused = false;
    await wait(() => !button().disabled);
    check(
      inputs().recipient.value === recipient && inputs().amount.value === '123',
      'identity readback restores sending without losing the draft'
    );
    button().click();
    await wait(() => document.querySelector('[role="dialog"]'));
    check(
      document.querySelector('[role="dialog"]').textContent.includes('123 test sats'),
      'a new review shows the retained amount after storage refresh'
    );
    value = {
      ...value,
      activeProfile: { identityKey: identityB },
      managers: {
        permissionsManager: {
          underlying: { getPublicKey: async () => ({ publicKey: identityB }) },
        },
        storageManager: {},
      },
    };
    render();
    await wait(() => inputs().recipient.value === '' && inputs().amount.value === '');
    check(
      !document.querySelector('[role="dialog"]'),
      'changing profiles clears the draft and the previous review'
    );
    enter(inputs().recipient, recipient);
    enter(inputs().amount, '124');
    await wait(() => !button().disabled);
    value = { ...value, environment: resolveWalletEnvironment('main') };
    render();
    await wait(() => inputs().recipient.value === '' && inputs().amount.value === '');
    check(button().disabled, 'changing networks clears the previous draft');
  } finally {
    root.unmount();
    host.remove();
    overrides.forEach((name, index) => {
      PaymentInbox.prototype[name] = original[index];
    });
  }
}

export async function checkSavedDraftRecovery(check) {
  const { Beef, Hash, Utils, PrivateKey, Transaction, LockingScript, UnlockingScript, P2PKH } =
    await import('@bsv/sdk');
  const { Wallet } = await import('@bsv/wallet-toolbox-client');
  const { PeerPayClient, decodePeerPayBody } = await import('@bsv/message-box-client');
  const { savedPaymentStoragePrefix } = await import('../../src/config.ts');
  const sender = PrivateKey.fromHex('01').toPublicKey().toString();
  const payee = PrivateKey.fromHex('02').toPublicKey().toString();
  const source = new Transaction();
  source.addOutput({ lockingScript: LockingScript.fromHex('51'), satoshis: 50 });
  const signed = new Transaction();
  signed.addInput({
    sourceTransaction: source,
    sourceOutputIndex: 0,
    unlockingScript: UnlockingScript.fromHex('51'),
  });
  signed.addOutput({
    satoshis: 25,
    lockingScript: new P2PKH().lock(PrivateKey.fromHex('01').toPublicKey().toAddress()),
  });
  const templateHash = Utils.toHex(
    Hash.sha256(
      Utils.toArray(
        JSON.stringify([
          signed.version,
          signed.lockTime,
          signed.inputs.map((input) => [
            input.sourceTXID ?? input.sourceTransaction?.id('hex'),
            input.sourceOutputIndex,
            input.sequence,
          ]),
          signed.outputs.map((output) => [output.satoshis, output.lockingScript.toHex()]),
        ]),
        'utf8'
      )
    )
  );
  const id = crypto.randomUUID();
  const key = savedPaymentStoragePrefix(sender, 'ttn') + id;
  const payment = {
    version: 1,
    id,
    sender,
    recipient: payee,
    amount: 25,
    chain: 'ttn',
    host: resolveWalletEnvironment('ttn').messageBoxHost,
    state: 'creating',
    checkpoint: {
      reference: 'cGVhY29jaw==',
      outputIndex: 0,
      derivationPrefix: 'cHJlZml4',
      derivationSuffix: 'c3VmZml4',
      templateHash,
    },
  };
  localStorage.setItem(key, JSON.stringify(payment));
  const wallet = {
    getPublicKey: async () => ({ publicKey: sender }),
    getNetwork: async () => ({ network: 'testnet' }),
    identityKey: sender,
    chain: 'ttn',
    listActions: async () => ({
      totalActions: 1,
      actions: [
        {
          isOutgoing: true,
          labels: [`peacock send ${id}`],
          txid: signed.id('hex'),
          status: 'unproven',
        },
      ],
    }),
    storage: {
      isActiveStorageProvider: () => true,
      runAsStorageProvider: async (read) =>
        read({
          getBeefForTransaction: async () => Beef.fromBinary(signed.toBEEF()),
        }),
    },
    createAction() {
      throw Error('A recovery must not create a payment');
    },
    signAction() {
      throw Error('A recovery must not sign a payment');
    },
  };
  Object.setPrototypeOf(wallet, Wallet.prototype);
  const overrides = ['initializeConnection', 'listenForLivePayments', 'disconnectWebSocket'];
  const original = overrides.map((name) => PaymentInbox.prototype[name]);
  for (const name of overrides) PaymentInbox.prototype[name] = async () => {};
  const send = PeerPayClient.prototype.sendMessage;
  let sends = 0;
  PeerPayClient.prototype.sendMessage = async ({ body }) => {
    const token = decodePeerPayBody(body);
    check(
      Transaction.fromAtomicBEEF(token.transaction).id('hex') === signed.id('hex'),
      'delivery recovers the exact original transaction'
    );
    sends++;
  };
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const find = (label) =>
    [...host.querySelectorAll('button')].find((button) => button.textContent === label);
  const wait = async (read) => {
    const end = performance.now() + 5000;
    while (performance.now() < end) {
      const result = read();
      if (result) return result;
      await new Promise(requestAnimationFrame);
    }
    throw Error('Saved payment did not reach the expected recovery state. ' + host.textContent);
  };
  try {
    root.render(
      h(
        MemoryRouter,
        { initialEntries: ['/dashboard/payments'] },
        h(
          WalletContext.Provider,
          {
            value: {
              managers: {
                permissionsManager: { underlying: wallet },
                storageManager: wallet.storage,
              },
              activeProfile: { identityKey: sender },
              adminOriginator: 'disposable-recovery-qa',
              settings: {},
              clients: {},
              environment: resolveWalletEnvironment('ttn'),
            },
          },
          h(Transfer)
        )
      )
    );
    await wait(() => find('Check wallet record'));
    check(
      !find('Retry delivery'),
      'a reopened signing checkpoint first offers a wallet record check'
    );
    (
      await wait(
        () =>
          find('Check wallet record') &&
          !find('Check wallet record').disabled &&
          find('Check wallet record')
      )
    ).click();
    await wait(() => find('Retry delivery'));
    check(
      host.textContent.includes('Original payment recovered.'),
      'checking the wallet makes the recovered original available for delivery'
    );
    check(sends === 0, 'checking the wallet does not deliver or request another payment');
    const retry = find('Retry delivery');
    check(
      retry.getBoundingClientRect().height >= 44,
      'the recovered delivery action remains accessible'
    );
    retry.focus();
    retry.click();
    await wait(() => host.textContent.includes('Sent to the recipient’s inbox'));
    check(sends === 1, 'retry delivery sends the same signed token once');
    check(!find('Retry delivery'), 'completed delivery removes the retry action');
  } finally {
    root.unmount();
    host.remove();
    localStorage.removeItem(key);
    overrides.forEach((name, index) => {
      PaymentInbox.prototype[name] = original[index];
    });
    PeerPayClient.prototype.sendMessage = send;
  }
}
