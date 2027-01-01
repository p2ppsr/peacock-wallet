import type { PeerPayClient } from '@bsv/message-box-client';
import { PublicKey } from '@bsv/sdk';
import { resolveWalletEnvironment, type WalletChain } from '../../../config';

export const BSV_DESKTOP_INBOX = 'https://messagebox.bsvblockchain.tech';
const mainInbox = resolveWalletEnvironment('main').messageBoxHost;
const testInbox = resolveWalletEnvironment('ttn').messageBoxHost;

function identityKey(value: string): string | undefined {
  if (!/^0[23][a-f0-9]{64}$/i.test(value)) return undefined;
  try {
    const key = PublicKey.fromString(value);
    if (key.validate() && key.toString() === value.toLowerCase()) return key.toString();
  } catch {
    /* An invalid key is never a payment destination. */
  }
  return undefined;
}

export function receivingLink(identity: string, network: WalletChain): string | undefined {
  if (network !== 'main') return undefined;
  const key = identityKey(identity);
  if (key) return `peerpay:${key}?${new URLSearchParams({ url: mainInbox, network: 'main' })}`;
  return undefined;
}

/** Never contact a server supplied by arbitrary pasted text. For custom services
 * use a single verified signed advertisement instead of a pasted URL. */
export function parseReceivingLink(value: string, network: WalletChain) {
  if (network !== 'main' || value.length > 2048) return undefined;
  const match = /^peerpay:(0[23][a-f0-9]{64})\?([^?#\s]+)$/i.exec(value);
  if (!match) return undefined;
  const key = identityKey(match[1]);
  const params = new URLSearchParams(match[2]);
  const host = params.get('url');
  if (!key || (host !== BSV_DESKTOP_INBOX && host !== mainInbox)) return undefined;
  for (const field of params.keys()) {
    if (!['url', 'network', 'sats', 'note'].includes(field) || params.getAll(field).length !== 1)
      return undefined;
  }
  if (params.has('network') && params.get('network') !== 'main') return undefined;
  const sats = params.get('sats');
  if (sats !== null && (!/^[1-9]\d{0,15}$/.test(sats) || Number(sats) > 2_100_000_000_000_000))
    return undefined;
  return { identityKey: key, host, amount: sats === null ? undefined : Number(sats) };
}

export function allowedDeliveryHost(host: string, chain: WalletChain): boolean {
  if (chain === 'ttn') return host === testInbox;
  try {
    const url = new URL(host);
    // Stored destinations must remain public DNS names even if the local
    // record was edited after the SDK verified the original advertisement.
    if (
      !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/i.test(url.hostname) ||
      /(?:^|\.)(localhost|local|lan|home|internal|test|invalid|example|example\.com)$/i.test(
        url.hostname
      )
    )
      return false;
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.hostname !== new URL(testInbox).hostname &&
      host.length <= 2048 &&
      url.href.replace(/\/+$/, '') === host
    );
  } catch {
    return false;
  }
}

export async function resolvePaymentRoute(
  client: Partial<Pick<PeerPayClient, 'queryAdvertisements'>>,
  recipient: string,
  network: WalletChain,
  amount: number,
  link?: string
): Promise<string> {
  if (link !== undefined) {
    const target = parseReceivingLink(link, network);
    if (
      target &&
      target.identityKey === recipient &&
      (target.amount === undefined || target.amount === amount)
    )
      return target.host;
    throw new Error(
      'This link doesn’t match the recipient, amount or network. Check the payment details.'
    );
  }
  if (network === 'ttn') return testInbox;
  // resolveHostForRecipient silently uses the sender's own service on an
  // empty result or outage. That is not evidence that the recipient reads it.
  if (identityKey(recipient) !== recipient) throw new Error('Check the recipient identity key.');
  const routes = await client.queryAdvertisements?.(recipient).catch((): never[] => []);
  const hosts = new Set(routes?.map((route) => route.host.replace(/\/+$/, '')));
  if (hosts.size === 1) {
    const [host] = hosts;
    if (allowedDeliveryHost(host, network)) return host;
  }
  throw new Error(
    'We couldn’t confirm the recipient’s inbox. Ask for their payment link and paste it in Recipient.'
  );
}
