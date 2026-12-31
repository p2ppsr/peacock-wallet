import { WalletError, WalletSessionError } from '@bsv/sdk';

export function walletErrorBody(error: unknown): Record<string, unknown> {
  if (error instanceof WalletSessionError) {
    return { code: error.code, message: error.message };
  }
  const json = WalletError.unknownToJson(error);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(json);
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
