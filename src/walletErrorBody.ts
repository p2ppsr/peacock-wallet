import { walletRefusalOutcome } from './walletRefusalOutcome';
import { WalletError, WalletSessionError } from '@bsv/sdk';

export function walletErrorBody(error: unknown): Record<string, unknown> {
  if (error instanceof WalletSessionError) {
    return { code: error.code, message: error.message };
  }
  // unknownToJson drops transaction fields from refusals. Once lost, the
  // caller may conclude a new payment is safe when one already exists.
  const uncertain = walletRefusalOutcome(error);
  if (uncertain) return uncertain;
  if (error instanceof WalletError && error.code === 1 && error.message.startsWith('ECPM')) {
    // HTTPWalletJSON reserves typed envelopes for supported structured errors.
    // A plain refusal keeps the published client's user-facing message.
    return { code: 'WALLET_PERMISSION_DENIED', message: error.message };
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(WalletError.unknownToJson(error));
  } catch {
    body = {
      message: error instanceof Error ? error.message : String(error)
    };
  }

  // The toolbox can emit an empty competitor list on other broadcast outcomes.
  // Preserve genuine conflict evidence and let the SDK validate it.
  if (body.code === 5 && Array.isArray(body.reviewActionResults)) {
    for (const result of body.reviewActionResults) {
      if (result?.status !== 'doubleSpend' &&
          Array.isArray(result?.competingTxs) && result.competingTxs.length === 0) {
        delete result.competingTxs;
      }
    }
  }

  // The published SDK only accepts numeric codes in typed HTTP envelopes.
  // Preserve an explicit refusal on a plain error. The message alone cannot
  // distinguish a cancelled payment from an unknown submission outcome.
  const code = (error as { code?: unknown } | null)?.code;
  if (body.code == null && typeof code === 'string' && code.length > 0) {
    body.code = code;
  }
  if (!Number.isSafeInteger(body.code)) delete body.isError;

  const message = typeof body.message === 'string'
    ? body.message
    : error instanceof Error
      ? error.message
      : String(error);

  if (message.includes('seekPermission=false')) {
    return {
      ...body,
      code: body.code ?? 'WALLET_PERMISSION_REQUIRED',
      message,
      retryable: true
    };
  }

  return body;
}
