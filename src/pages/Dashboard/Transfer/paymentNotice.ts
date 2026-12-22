import * as Messages from '@bsv/message-box-client';
import {
  PeerPayClient,
  STANDARD_PAYMENT_MESSAGEBOX,
  type PaymentToken,
  type PeerMessage,
} from '@bsv/message-box-client';
import { stringifyBRC100 } from '@bsv/sdk/wallet/BRC100ByteEncoding';

type Instructions = PaymentToken['customInstructions'];
type Notice = Partial<Instructions> & { customInstructions?: Instructions };

function instructions(body: Notice): Instructions {
  const nested = Object.prototype.hasOwnProperty.call(body, 'customInstructions');
  const value = nested ? body.customInstructions : body;
  if (
    !value?.derivationPrefix ||
    !value.derivationSuffix ||
    typeof value.derivationPrefix !== 'string' ||
    typeof value.derivationSuffix !== 'string' ||
    (nested &&
      (Object.prototype.hasOwnProperty.call(body, 'derivationPrefix') ||
        Object.prototype.hasOwnProperty.call(body, 'derivationSuffix')) &&
      (value.derivationPrefix !== body.derivationPrefix ||
        value.derivationSuffix !== body.derivationSuffix))
  ) {
    throw new Error('Incomplete or conflicting payment instructions');
  }
  return { derivationPrefix: value.derivationPrefix, derivationSuffix: value.derivationSuffix };
}

/** Keep previously signed bodies byte-for-byte on retry. Only new notices emit both layouts. */
export function encodeNotice(token: PaymentToken): string {
  return stringifyBRC100({ ...token, ...instructions(token) });
}

export function readNotice(value: string | Record<string, unknown>): PaymentToken {
  const body = typeof value === 'string' ? JSON.parse(value) : value;
  if (typeof body !== 'object' || !body || Array.isArray(body)) throw new Error('Invalid payment');
  return { ...body, customInstructions: instructions(body) };
}

// Compatibility with clients preceding dual-layout support. Change only the
// already decrypted payment body. PeerPay still validates sender, amount,
// transaction and fresh inbox membership on its normal authenticated paths.
function normalize(message: PeerMessage): PeerMessage {
  try {
    return { ...message, body: readNotice(message.body) };
  } catch {
    // Keep the entry in cardinality checks, but make it ineligible for credit.
    return { ...message, body: {} };
  }
}

class CompatiblePeerPayClient extends PeerPayClient {
  override async listMessages(args: Parameters<PeerPayClient['listMessages']>[0]) {
    const messages = await super.listMessages(args);
    return args.messageBox === STANDARD_PAYMENT_MESSAGEBOX ? messages.map(normalize) : messages;
  }
  override async listMessagesLite(args: Parameters<PeerPayClient['listMessagesLite']>[0]) {
    const messages = await super.listMessagesLite(args);
    return args.messageBox === STANDARD_PAYMENT_MESSAGEBOX ? messages.map(normalize) : messages;
  }
  override async listenForLiveMessages(
    args: Parameters<PeerPayClient['listenForLiveMessages']>[0]
  ) {
    if (args.messageBox !== STANDARD_PAYMENT_MESSAGEBOX) return super.listenForLiveMessages(args);
    return super.listenForLiveMessages({
      ...args,
      onMessage: (message) => args.onMessage(normalize(message)),
    });
  }
}

// Keep host binding and routing inside the native client as soon as it supports both forms.
export const WalletPeerPayClient =
  'decodePeerPayBody' in Messages ? PeerPayClient : CompatiblePeerPayClient;
