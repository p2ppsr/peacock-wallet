import { walletErrorBody } from './walletErrorBody';
import { resolveWalletSession, walletSessionOriginScope } from './walletSession';
import {
  WalletInterface,
  WalletSessionError,
  validateWalletSessionRequest,
  WALLET_SESSION_HEADER,
  type WalletSessionRegistry,
  type WalletSessionResult,
  CreateActionArgs,
  SignActionArgs,
  AbortActionArgs,
  ListActionsArgs,
  InternalizeActionArgs,
  ListOutputsArgs,
  RelinquishOutputArgs,
  GetPublicKeyArgs,
  RevealCounterpartyKeyLinkageArgs,
  RevealSpecificKeyLinkageArgs,
  WalletEncryptArgs,
  WalletDecryptArgs,
  CreateHmacArgs,
  VerifyHmacArgs,
  CreateSignatureArgs,
  VerifySignatureArgs,
  AcquireCertificateArgs,
  ListCertificatesArgs,
  ProveCertificateArgs,
  RelinquishCertificateArgs,
  DiscoverByIdentityKeyArgs,
  DiscoverByAttributesArgs,
  GetHeaderArgs,
} from '@bsv/sdk';
import { listen, emit } from '@tauri-apps/api/event'
import { invoke } from '@tauri-apps/api/core'
import { startBinaryBridge } from './binaryBridge'
import {
  INVALID_REQUEST,
  normalizeBridgePath,
  UNKNOWN_WALLET_PATH
} from './walletBridgePreLogin'
import {
  normalizeBridgeHeaders,
  normalizeBridgeOriginatorValue,
  parseBridgeOrigin,
  RESERVED_ORIGIN,
  WalletBridgeOriginError
} from './walletBridgeOrigin'
import { parseWalletPayload, stringifyWalletPayload } from './walletByteJson'

class HttpRequestError extends Error {
  status: number;
  code: string;

  constructor(status: number, message: string, code = INVALID_REQUEST) {
    super(message);
    this.name = 'HttpRequestError';
    this.status = status;
    this.code = code;
  }
}

type HttpWalletResponse = { request_id: number; status: number; body?: unknown };
export type PermissionBaselineCounts = {
  protocols: number;
  baskets: number;
  certificates: number;
  spending: number;
};
export type ActivePromptSummary = {
  kind: 'basket' | 'certificate' | 'protocol' | 'spending' | 'group' | 'counterparty';
  originator?: string;
  categories?: string[];
};
export type WalletBridgeInspector = {
  getPermissionBaseline: (originator: string) => Promise<PermissionBaselineCounts>;
  getActivePromptSummary?: () => ActivePromptSummary | null;
  warmStorageConnection?: () => void;
  walletSessions?: WalletSessionRegistry;
};

let activeListenerToken = 0;
let activeUnlisten: (() => void) | undefined;

const detachActiveListener = () => {
  if (!activeUnlisten) {
    return;
  }

  try {
    activeUnlisten();
  } catch (error) {
    console.error('Failed to detach previous wallet listener:', error);
  } finally {
    activeUnlisten = undefined;
  }
};

const extractRequestId = (payload: unknown): number | undefined => {
  if (typeof payload !== 'string') {
    return undefined;
  }

  try {
    const parsed = JSON.parse(payload);
    if (parsed && typeof parsed.request_id === 'number') {
      return parsed.request_id;
    }
    if (parsed && typeof parsed.request_id === 'string') {
      const asNumber = Number(parsed.request_id);
      if (!Number.isNaN(asNumber)) {
        return asNumber;
      }
    }
  } catch {
    const numericMatch = payload.match(/"request_id"\s*:\s*(\d+)/);
    if (numericMatch) {
      return Number(numericMatch[1]);
    }
    const stringMatch = payload.match(/"request_id"\s*:\s*"(.*?)"/);
    if (stringMatch) {
      const asNumber = Number(stringMatch[1]);
      if (!Number.isNaN(asNumber)) {
        return asNumber;
      }
    }
  }

  return undefined;
};

const toBodyString = (payload: unknown): string => {
  if (payload === undefined) {
    return '';
  }

  if (typeof payload === 'string') {
    return payload;
  }

  try {
    return stringifyWalletPayload(payload);
  } catch (error) {
    console.error('Failed to serialize response payload:', error);
    return '';
  }
};

const yieldToMainThread = (): Promise<void> => {
  if (typeof window === 'undefined') {
    return Promise.resolve();
  }

  const idleCallback = (window as unknown as { requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => number }).requestIdleCallback;
  if (typeof idleCallback === 'function') {
    return new Promise((resolve) => {
      idleCallback(() => resolve(), { timeout: 16 });
    });
  }

  return new Promise((resolve) => {
    window.setTimeout(resolve, 0);
  });
};

type QueueTask = () => Promise<void>;

class AsyncRequestQueue {
  private active = 0;
  private readonly queue: QueueTask[] = [];

  constructor(
    private readonly concurrency: number,
    private readonly maxQueueSize: number
  ) { }

  enqueue(task: QueueTask): boolean {
    if (this.active >= this.concurrency) {
      if (this.maxQueueSize >= 0 && this.queue.length >= this.maxQueueSize) {
        return false;
      }
      this.queue.push(task);
      return true;
    }

    this.runTask(task);
    return true;
  }

  private runTask(task: QueueTask): void {
    this.active += 1;
    task()
      .catch((error) => {
        console.error('[AsyncRequestQueue] task failed:', error);
      })
      .finally(() => {
        this.active -= 1;
        this.pump();
      });
  }

  private pump(): void {
    if (this.active >= this.concurrency) {
      return;
    }
    const next = this.queue.shift();
    if (!next) {
      return;
    }
    this.runTask(next);
  }

  get size(): number {
    return this.queue.length + this.active;
  }
}

const safeEmitResponse = async (requestId: number, status: number, payload: unknown): Promise<void> => {
  try {
    await emit('ts-response', {
      request_id: requestId,
      status,
      body: toBodyString(payload)
    });
  } catch (error) {
    console.error('Failed to emit ts-response:', error);
  }
};

async function setBridgeAcceptsRequests(accepts: boolean): Promise<void> {
  try {
    await invoke('set_wallet_bridge_accepts_requests', { accepts });
  } catch (error) {
    console.debug('Failed to update wallet bridge readiness:', error);
  }
}

function toHttpRequestError(error: unknown): HttpRequestError {
  if (error instanceof WalletBridgeOriginError) {
    return new HttpRequestError(error.code === RESERVED_ORIGIN ? 403 : 400, error.message, error.code);
  }
  return new HttpRequestError(400, error instanceof Error ? error.message : String(error));
}

function inspectOriginatorFromPath(path: string): string {
  const parsed = new URL(path, 'http://wallet.local');
  const raw = parsed.searchParams.get('originator');
  if (!raw) throw new HttpRequestError(400, 'originator query parameter is required', INVALID_REQUEST);
  try {
    return normalizeBridgeOriginatorValue(raw);
  } catch (error) {
    throw toHttpRequestError(error);
  }
}

export const onWalletReady = async (
  rawWallet: WalletInterface,
  inspector?: WalletBridgeInspector
): Promise<(() => void) | undefined> => {
  detachActiveListener();
  const listenerToken = ++activeListenerToken;
  const requestQueue = new AsyncRequestQueue(8, 256);

  type ScopedRequest = { wallet: WalletInterface } | { session: WalletSessionResult; origin: string; scope: string } | { error: unknown };
  const handleWalletRequest = async (payloadText: string, requestIdHint?: number, scoped?: ScopedRequest): Promise<void> => {
    const wallet = scoped && 'wallet' in scoped ? scoped.wallet : rawWallet;
    let responded = false;
    let requestId: number | undefined = requestIdHint;
    let response: HttpWalletResponse | undefined;

    try {
      if (!payloadText) {
        throw new HttpRequestError(400, 'Invalid request payload', INVALID_REQUEST);
      }

      if (scoped && 'error' in scoped) throw scoped.error;
      await yieldToMainThread();

      const req = JSON.parse(payloadText);
      const parsedRequestId =
        typeof req.request_id === 'number'
          ? req.request_id
          : Number(req.request_id);

      if (!Number.isFinite(parsedRequestId)) {
        throw new HttpRequestError(400, 'Invalid request_id', INVALID_REQUEST);
      }

      requestId = parsedRequestId;
      req.request_id = parsedRequestId;

      const headers = normalizeBridgeHeaders(req.headers);
      req.headers = headers;
      let origin: string;
      try {
        origin = parseBridgeOrigin(headers);
      } catch (error) {
        throw toHttpRequestError(error);
      }

      function responseFromError(error: unknown, method: string): { request_id: number; status: number; body: unknown } {
        if (error instanceof WalletSessionError) throw error;
        console.error(`${method} returned a wallet error`)
        return {
          request_id: req.request_id,
          status: 400,
          body: walletErrorBody(error)
        };
      }

      const path = normalizeBridgePath(req.path);

      switch (path) {
        case '/walletSession': {
          if (req.method !== 'POST') {
            response = { request_id: req.request_id, status: 405,
              body: { code: INVALID_REQUEST, message: 'Connect a wallet session using POST.' } };
          } else if (!inspector?.walletSessions) {
            response = { request_id: req.request_id, status: 404,
              body: { code: UNKNOWN_WALLET_PATH, message: 'Wallet sessions are unavailable.' } };
          } else {
            if (!scoped || !('session' in scoped)) throw new WalletSessionError();
            // Recheck the ingress capture after queueing and scheduling.
            inspector.walletSessions.resolve(scoped.session.sessionToken, scoped.origin, scoped.scope);
            response = { request_id: req.request_id, status: 200, body: scoped.session };
          }
          break;
        }

        case '/__wallet-inspect/permission-baseline': {
          if (!import.meta.env.DEV || !inspector) {
            response = {
              request_id: req.request_id,
              status: 404,
              body: JSON.stringify({
                code: UNKNOWN_WALLET_PATH,
                message: 'Unknown wallet path: ' + path,
                retryable: false
              }),
            }
            break
          }

          try {
            const targetOriginator = inspectOriginatorFromPath(req.path)
            const counts = await inspector.getPermissionBaseline(targetOriginator)
            response = {
              request_id: req.request_id,
              status: 200,
              body: JSON.stringify({
                originator: targetOriginator,
                counts,
                activePrompt: inspector.getActivePromptSummary?.() ?? null
              }),
            }
          } catch (error) {
            if (error instanceof HttpRequestError) throw error
            response = responseFromError(error, 'permissionBaseline');
          }
          break
        }

        // 1. createAction
        case '/createAction': {
          try {
            if (!scoped) inspector?.warmStorageConnection?.()
            const args = parseWalletPayload(req.body) as CreateActionArgs;

            const result = await wallet.createAction(args, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            response = responseFromError(error, 'createAction');
          }
          break
        }

        // 2. signAction
        case '/signAction': {
          try {
            const args = parseWalletPayload(req.body) as SignActionArgs

            const result = await wallet.signAction(args, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            response = responseFromError(error, 'signAction');
          }
          break
        }

        // 3. abortAction
        case '/abortAction': {
          try {
            const args = parseWalletPayload(req.body) as AbortActionArgs

            const result = await wallet.abortAction(args, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            response = responseFromError(error, 'abortAction');
          }
          break
        }

        // 4. listActions
        case '/listActions': {
          try {
            const args = parseWalletPayload(req.body) as ListActionsArgs

            const result = await wallet.listActions(args, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            response = responseFromError(error, 'listActions');
          }
          break
        }

        // 5. internalizeAction
        case '/internalizeAction': {
          try {
            const args = parseWalletPayload(req.body) as InternalizeActionArgs

            const result = await wallet.internalizeAction(args, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            response = responseFromError(error, 'internalizeAction');
          }
          break
        }

        // 6. listOutputs
        case '/listOutputs': {
          try {
            const args = parseWalletPayload(req.body) as ListOutputsArgs

            const result = await wallet.listOutputs(args, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            response = responseFromError(error, 'listOutputs');
          }
          break
        }

        // 7. relinquishOutput
        case '/relinquishOutput': {
          try {
            const args = parseWalletPayload(req.body) as RelinquishOutputArgs

            const result = await wallet.relinquishOutput(args, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            response = responseFromError(error, 'relinquishOutput');
          }
          break
        }

        // 8. getPublicKey
        case '/getPublicKey': {
          try {
            const args = parseWalletPayload(req.body) as GetPublicKeyArgs

            const result = await wallet.getPublicKey(args, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            console.error('getPublicKey error:', error)
            response = {
              request_id: req.request_id,
              status: error instanceof WalletSessionError ? 409 : 400,
              body: walletErrorBody(error),
            }
          }
          break
        }

        // 9. revealCounterpartyKeyLinkage
        case '/revealCounterpartyKeyLinkage': {
          try {
            const args = parseWalletPayload(req.body) as RevealCounterpartyKeyLinkageArgs

            const result = await wallet.revealCounterpartyKeyLinkage(args, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            console.error('revealCounterpartyKeyLinkage error:', error)
            response = {
              request_id: req.request_id,
              status: error instanceof WalletSessionError ? 409 : 400,
              body: walletErrorBody(error),
            }
          }
          break
        }

        // 10. revealSpecificKeyLinkage
        case '/revealSpecificKeyLinkage': {
          try {
            const args = parseWalletPayload(req.body) as RevealSpecificKeyLinkageArgs

            const result = await wallet.revealSpecificKeyLinkage(args, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            console.error('revealSpecificKeyLinkage error:', error)
            response = {
              request_id: req.request_id,
              status: error instanceof WalletSessionError ? 409 : 400,
              body: walletErrorBody(error),
            }
          }
          break
        }

        // 11. encrypt
        case '/encrypt': {
          try {
            const args = parseWalletPayload(req.body) as WalletEncryptArgs

            const result = await wallet.encrypt(args, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            console.error('encrypt error:', error)
            response = {
              request_id: req.request_id,
              status: error instanceof WalletSessionError ? 409 : 400,
              body: walletErrorBody(error),
            }
          }
          break
        }

        // 12. decrypt
        case '/decrypt': {
          try {
            const args = parseWalletPayload(req.body) as WalletDecryptArgs

            const result = await wallet.decrypt(args, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            console.error('decrypt error:', error)
            response = {
              request_id: req.request_id,
              status: error instanceof WalletSessionError ? 409 : 400,
              body: walletErrorBody(error),
            }
          }
          break
        }

        // 13. createHmac
        case '/createHmac': {
          try {
            const args = parseWalletPayload(req.body) as CreateHmacArgs

            const result = await wallet.createHmac(args, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            console.error('createHmac error:', error)
            response = {
              request_id: req.request_id,
              status: error instanceof WalletSessionError ? 409 : 400,
              body: walletErrorBody(error),
            }
          }
          break
        }

        // 14. verifyHmac
        case '/verifyHmac': {
          try {
            const args = parseWalletPayload(req.body) as VerifyHmacArgs

            const result = await wallet.verifyHmac(args, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            console.error('verifyHmac error:', error)
            response = {
              request_id: req.request_id,
              status: error instanceof WalletSessionError ? 409 : 400,
              body: walletErrorBody(error),
            }
          }
          break
        }

        // 15. createSignature
        case '/createSignature': {
          try {
            const args = parseWalletPayload(req.body) as CreateSignatureArgs

            const result = await wallet.createSignature(args, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            console.error('createSignature error:', error)
            response = {
              request_id: req.request_id,
              status: error instanceof WalletSessionError ? 409 : 400,
              body: walletErrorBody(error),
            }
          }
          break
        }

        // 16. verifySignature
        case '/verifySignature': {
          try {
            const args = parseWalletPayload(req.body) as VerifySignatureArgs

            const result = await wallet.verifySignature(args, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            console.error('verifySignature error:', error)
            response = {
              request_id: req.request_id,
              status: error instanceof WalletSessionError ? 409 : 400,
              body: walletErrorBody(error),
            }
          }
          break
        }

        // 17. acquireCertificate
        case '/acquireCertificate': {
          try {
            const args = parseWalletPayload(req.body) as AcquireCertificateArgs

            const result = await wallet.acquireCertificate(args, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            response = responseFromError(error, 'acquireCertificate');
          }
          break
        }

        // 18. listCertificates
        case '/listCertificates': {
          try {
            const args = parseWalletPayload(req.body) as ListCertificatesArgs

            const result = await wallet.listCertificates(args, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            response = responseFromError(error, 'listCertificates');
          }
          break
        }

        // 19. proveCertificate
        case '/proveCertificate': {
          try {
            const args = parseWalletPayload(req.body) as ProveCertificateArgs

            const result = await wallet.proveCertificate(args, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            response = responseFromError(error, 'proveCertificate');
          }
          break
        }

        // 20. relinquishCertificate
        case '/relinquishCertificate': {
          try {
            const args = parseWalletPayload(req.body) as RelinquishCertificateArgs

            const result = await wallet.relinquishCertificate(args, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            response = responseFromError(error, 'relinquishCertificate');
          }
          break
        }

        // 21. discoverByIdentityKey
        case '/discoverByIdentityKey': {
          try {
            const args = parseWalletPayload(req.body) as DiscoverByIdentityKeyArgs

            const result = await wallet.discoverByIdentityKey(args, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            response = responseFromError(error, 'discoverByIdentityKey');
          }
          break
        }

        // 22. discoverByAttributes
        case '/discoverByAttributes': {
          try {
            const args = parseWalletPayload(req.body) as DiscoverByAttributesArgs

            const result = await wallet.discoverByAttributes(args, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            response = responseFromError(error, 'discoverByAttributes');
          }
          break
        }

        // 23. isAuthenticated
        case '/isAuthenticated': {
          try {
            const result = await wallet.isAuthenticated({}, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            console.error('isAuthenticated error:', error)
            response = {
              request_id: req.request_id,
              status: error instanceof WalletSessionError ? 409 : 400,
              body: walletErrorBody(error),
            }
          }
          break
        }

        // 24. waitForAuthentication
        case '/waitForAuthentication': {
          try {
            const result = await wallet.waitForAuthentication({}, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            console.error('waitForAuthentication error:', error)
            response = {
              request_id: req.request_id,
              status: error instanceof WalletSessionError ? 409 : 400,
              body: walletErrorBody(error),
            }
          }
          break
        }

        // 25. getHeight
        case '/getHeight': {
          try {
            const result = await wallet.getHeight({}, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            console.error('getHeight error:', error)
            response = {
              request_id: req.request_id,
              status: error instanceof WalletSessionError ? 409 : 400,
              body: walletErrorBody(error),
            }
          }
          break
        }

        // 26. getHeaderForHeight
        case '/getHeaderForHeight': {
          try {
            const args = parseWalletPayload(req.body) as GetHeaderArgs

            const result = await wallet.getHeaderForHeight(args, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            console.error('getHeaderForHeight error:', error)
            response = {
              request_id: req.request_id,
              status: error instanceof WalletSessionError ? 409 : 400,
              body: walletErrorBody(error),
            }
          }
          break
        }

        // 27. getNetwork
        case '/getNetwork': {
          try {
            const result = await wallet.getNetwork({}, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            console.error('getNetwork error:', error)
            response = {
              request_id: req.request_id,
              status: error instanceof WalletSessionError ? 409 : 400,
              body: walletErrorBody(error),
            }
          }
          break
        }

        // 28. getVersion
        case '/getVersion': {
          try {
            const result = await wallet.getVersion({}, origin)
            response = {
              request_id: req.request_id,
              status: 200,
              body: stringifyWalletPayload(result),
            }
          } catch (error) {
            console.error('getVersion error:', error)
            response = {
              request_id: req.request_id,
              status: error instanceof WalletSessionError ? 409 : 400,
              body: walletErrorBody(error),
            }
          }
          break
        }

        default: {
          response = {
            request_id: req.request_id,
            status: 404,
            body: JSON.stringify({
              code: UNKNOWN_WALLET_PATH,
              message: 'Unknown wallet path: ' + path,
              retryable: false
            }),
          }
          break
        }
      }

      if (!response) {
        throw new Error(`No response generated for wallet path: ${req.path}`);
      }

      await safeEmitResponse(response.request_id, response.status, response.body);
      responded = true;
    } catch (error) {
      if (error instanceof WalletSessionError) {
        const id = requestId ?? extractRequestId(payloadText);
        if (typeof id === 'number') {
          await safeEmitResponse(id, 409, { code: error.code, message: error.message });
          responded = true;
        }
        return;
      }
      if (error instanceof HttpRequestError) {
        console.warn('Wallet request rejected:', error.message);
        const id = requestId ?? extractRequestId(payloadText);
        if (typeof id === 'number') {
          await safeEmitResponse(id, error.status, {
            code: error.code,
            message: error.message,
            retryable: false
          });
          responded = true;
        } else {
          console.warn('Unable to respond to wallet request without request_id');
        }
        return;
      }

      console.error('Error handling http-request event:', error);

      if (!responded) {
        const id = requestId ?? extractRequestId(payloadText);
        if (typeof id === 'number') {
          await safeEmitResponse(id, 500, {
            message: error instanceof Error ? error.message : String(error)
          });
          responded = true;
        } else {
          console.error('Unable to respond to wallet request: missing request_id in payload');
        }
      }
    }
  };

  let stopBinaryBridge: (() => void) | undefined
  try {
    stopBinaryBridge = await startBinaryBridge(rawWallet)
  } catch (error) {
    console.error('Failed to start binary substrate bridge:', error)
  }

  const unlisten = await listen('http-request', (event) => {
    const payloadText = typeof event.payload === 'string' ? event.payload : '';
    const requestIdHint = extractRequestId(payloadText);
    let scoped: ScopedRequest | undefined;
    try {
      const request = JSON.parse(payloadText);
      const headers = normalizeBridgeHeaders(request.headers);
      const token = headers[WALLET_SESSION_HEADER.toLowerCase()];
      const isHandshake = normalizeBridgePath(request.path) === '/walletSession' && request.method === 'POST';
      if (token !== undefined || (isHandshake && inspector?.walletSessions)) {
        if (!inspector?.walletSessions) throw new WalletSessionError();
        const origin = parseBridgeOrigin(headers);
        const scope = walletSessionOriginScope(headers, origin);
        if (isHandshake && token !== undefined) inspector.walletSessions.resolve(token, origin, scope);
        if (isHandshake) {
          let expected;
          try { expected = parseWalletPayload(request.body); }
          catch { throw new HttpRequestError(400, 'Invalid wallet session request.', INVALID_REQUEST); }
          scoped = { session: inspector.walletSessions.create(validateWalletSessionRequest(expected), origin, scope), origin, scope };
        } else {
          scoped = { wallet: resolveWalletSession(inspector.walletSessions, token, origin, scope) };
        }
      }
    } catch (error) {
      scoped = { error: error instanceof WalletBridgeOriginError ? toHttpRequestError(error) : error };
    }

    const accepted = requestQueue.enqueue(async () => {
      if (listenerToken !== activeListenerToken) {
        if (typeof requestIdHint === 'number') {
          await safeEmitResponse(requestIdHint, 409, {
            code: 'WALLET_SESSION_CHANGED',
            message: 'Your wallet profile changed. Reconnect and review this payment again.'
          });
        } else {
          console.warn('Dropping wallet request because session changed before processing.');
        }
        return;
      }

      try {
        await handleWalletRequest(payloadText, requestIdHint, scoped);
      } catch (error) {
        console.error('Unhandled wallet request error:', error);
      }
    });

    if (!accepted) {
      if (typeof requestIdHint === 'number') {
        void safeEmitResponse(requestIdHint, 429, {
          message: 'Wallet is busy. Please retry shortly.'
        });
      } else {
        console.warn('Dropping wallet request because queue is full and request_id is missing.');
      }
    } else if (requestQueue.size > 128) {
      console.warn(`Wallet request queue length high: ${requestQueue.size}`);
    }
  });

  const wrappedUnlisten = () => {
    try {
      unlisten();
    } catch (error) {
      console.error('Failed to detach wallet http-request listener:', error);
    }
    if (stopBinaryBridge) {
      try {
        stopBinaryBridge();
      } catch (error) {
        console.error('Failed to stop binary substrate bridge:', error);
      }
      stopBinaryBridge = undefined;
    }
    if (activeListenerToken === listenerToken) {
      activeUnlisten = undefined;
    }
    void setBridgeAcceptsRequests(false);
  };

  activeUnlisten = wrappedUnlisten;
  await setBridgeAcceptsRequests(true);
  return wrappedUnlisten;
};
