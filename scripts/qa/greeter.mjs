// Synthetic wallets only. Exercise the published key manager, without services or signing.
import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { SimpleWalletManager } from '@bsv/wallet-toolbox-client';
import { AppThemeProvider } from '../../src/components/Theme.tsx';
import { UserContext } from '../../src/UserContext.tsx';
import { WalletContext } from '../../src/WalletContext.tsx';
import { ACTIVE_WALLET_ENVIRONMENT as environment, walletEnvironmentStorageKey } from '../../src/config.ts';
import { InactiveWalletLocationError } from '../../src/walletLocationError.ts';
import Greeter from '../../src/pages/Greeter/index.tsx';

const pause = () => new Promise(resolve => setTimeout(resolve, 40));

export async function runGreeterQA() {
  const checks = [];
  const check = (ok, message) => { if (!ok) throw Error(message); checks.push(message); };
  const wait = async (test, message) => {
    const end = performance.now() + 5000;
    while (!test() && performance.now() < end) await pause();
    check(test(), message);
  };
  const compact = innerWidth <= 400;
  const host = document.body.appendChild(document.createElement('main'));
  const root = createRoot(host);
  const button = name => [...document.querySelectorAll('button')].find(el => el.textContent.trim() === name);
  const activate = async name => {
    const target = button(name);
    if (!target || target.disabled) throw Error('Unavailable action: ' + name);
    target.focus();
    await globalThis.greeterKey('Enter');
    await pause();
  };
  const entry = () => host.querySelector('#wallet-entry');
  const fill = async text => {
    const field = entry();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, text);
    field.dispatchEvent(new Event('input', {bubbles: true}));
    await pause();
  };
  const observe = async state => {
    check(document.documentElement.scrollWidth <= innerWidth + 1, state + ' fits width');
    check([...document.querySelectorAll('button')].every(el =>
      el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1), state + ' has no clipped action');
    await globalThis.observeGreeter?.(state);
  };
  const key = walletEnvironmentStorageKey('primaryKeyHex');
  const phrase = walletEnvironmentStorageKey('mnemonic12');
  const snapshot = walletEnvironmentStorageKey('snap');
  const noWrites = () => [key, phrase, snapshot].every(name => localStorage.getItem(name) == null);
  let attempts = 0;
  const manager = new SimpleWalletManager('greeter.example', async () => {
    attempts++;
    if (attempts === 1) throw Error('Synthetic service interruption');
    return {};
  });
  const mode = compact ? 'light' : 'dark';
  const render = async (id, walletManager = manager) => {
    root.render(h(MemoryRouter, {key: id, initialEntries: ['/']},
      h(UserContext.Provider, {value: {pageLoaded: true, appName: 'Peacock Wallet'}},
        h(WalletContext.Provider, {value: {environment, walletHydrating: false, walletStartupError: id === 'saved' ? 'Try reopening your wallet.' : undefined, managers: {walletManager}, settings: {theme: {mode}}}},
          h(AppThemeProvider, null, h(Routes, null,
            h(Route, {path: '/', element: h(Greeter)}),
            h(Route, {path: '/recovery/wallet-data', element: 'Data restore'}),
            h(Route, {path: '/dashboard/home', element: 'Wallet open'})))))));
    await wait(() => button('Restore wallet data file'), 'Restore is reachable before sign-in');
  };
  try {
    localStorage.setItem('userTheme', mode);
    if (compact) document.documentElement.style.fontSize = '200%';
    await render('fresh');
    check(environment.name === (compact ? 'teratestnet' : 'mainnet'), 'Expected network loaded');
    check(host.innerText.includes(compact ? 'Test funds only' : 'Real funds'), 'Network stakes visible before choosing');
    await observe('welcome');
    await activate('Change network');
    await pause();
    await activate(compact ? 'Mainnet · Real funds' : 'TerraTestNet · Test funds only');
    await wait(() => document.querySelector('[role="dialog"]'), 'Switch requires confirmation');
    await observe('switch');
    await activate('Cancel');
    await wait(() => !document.querySelector('[role="dialog"]'), 'Can cancel switching networks');
    await activate('Restore wallet data file');
    check(host.textContent.includes('Data restore') && noWrites(), 'Data restore does not change keys');
    await render('first');
    await activate('Create a wallet');
    check(host.textContent.includes('Recovery phrase hidden') && noWrites(), 'Generation neither reveals nor saves the phrase');
    check(button('Save and open wallet').disabled && host.querySelector('input').disabled, 'Backup must be reviewed first');
    await observe('backup');
    await activate('Create with a hex key instead');
    check(host.textContent.includes('Hex key hidden') && noWrites(), 'New key is hidden and remains unsaved');
    await activate('Show hex key');
    window.dispatchEvent(new Event('blur'));
    await wait(() => host.textContent.includes('Hex key hidden'), 'Losing focus conceals key');
    await activate('Discard and go back');
    check(noWrites(), 'Discard leaves no credentials');
    await activate('Use a recovery phrase or key');
    await fill('invalid phrase');
    await activate('Show recovery phrase');
    check(entry().type === 'text', 'Can inspect the entered phrase');
    await activate('Use a hex key instead');
    check(entry().type === 'password' && !entry().value, 'Changing fields clears and masks input');
    await fill('xx');
    await activate('Save and open wallet');
    check(host.querySelector('[role="alert"]')?.textContent.includes('64-character') && noWrites() && attempts === 0, 'Helpful local error without opening a wallet');
    await observe('invalid');
    await activate('Back');
    await activate('Create a wallet');
    await activate('Show recovery phrase');
    window.dispatchEvent(new Event('pagehide'));
    await wait(() => host.textContent.includes('Recovery phrase hidden'), 'Leaving the page remasks the phrase');
    host.querySelector('input[type=checkbox]').focus();
    await globalThis.greeterKey('Space');
    await wait(() => !button('Save and open wallet').disabled, 'Acknowledging the backup enables save');
    await activate('Save and open wallet');
    await wait(() => host.textContent.includes('wasn’t saved'), 'Interruption explained');
    check(attempts === 1 && noWrites(), 'A failed attempt leaves no sign-in');
    await activate('Save and open wallet');
    await wait(() => host.textContent.includes('Wallet open'), 'Same wallet opens on retry');
    check(attempts === 2 && [key, phrase, snapshot].every(name => localStorage.getItem(name)), 'One sign-in saved after success');
    const oldKey = localStorage.getItem(key);
    let recoveryAttempts = 0;
    const recovery = new SimpleWalletManager('greeter.example', async () => {
      if (++recoveryAttempts === 1) throw new InactiveWalletLocationError();
      return {};
    });
    await render('saved', recovery);
    check(button('Try again') && !button('Create a wallet'), 'Saved users can retry and cannot accidentally regenerate');
    await activate('Use a recovery phrase or key');
    check(!entry().value, 'No saved access in the input');
    await fill('different phrase');
    check(button('Replace sign-in and open').disabled && localStorage.getItem(key) === oldKey, 'Cannot implicitly replace saved access');
    await observe('replace');
    await activate('Use a hex key instead');
    await fill('aa'.repeat(32));
    host.querySelector('input[type=checkbox]').focus();
    await globalThis.greeterKey('Space');
    await wait(() => !button('Replace sign-in and open').disabled, 'Explicit backup acknowledgement required');
    await activate('Replace sign-in and open');
    await wait(() => host.textContent.includes('This copy is a backup.'), 'Backup guidance survives a failed import');
    check(localStorage.getItem(key) === oldKey, 'Opening an inactive backup does not replace the wallet');
    const write = Storage.prototype.setItem;
    try {
      Storage.prototype.setItem = function (name, value) {
        if (name === snapshot) throw Error('Synthetic storage interruption');
        return write.call(this, name, value);
      };
      await activate('Replace sign-in and open');
      await wait(() => host.textContent.includes('Couldn’t save this sign-in'), 'A disk error keeps the user out of the wrong wallet');
      check(localStorage.getItem(key) === oldKey && !recovery.authenticated, 'Failure preserves access and closes the unsaved session');
    } finally {
      Storage.prototype.setItem = write;
    }
    await activate('Replace sign-in and open');
    await wait(() => host.textContent.includes('Wallet open'), 'Import can finish after storage recovers');
    check(localStorage.getItem(key) === 'aa'.repeat(32) && recovery.authenticated, 'Only the confirmed backup is now active');
    return checks;
  } finally {
    root.unmount();
    host.remove();
  }
}
