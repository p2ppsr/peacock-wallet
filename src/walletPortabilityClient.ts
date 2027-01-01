import { invoke } from '@tauri-apps/api/core';
import { PortabilityError, type PortabilityErrorCode } from './walletPortability';
import type { PortabilityRequest } from './walletPortability.worker';

export async function runPortabilityWorker<T>(
  request: PortabilityRequest,
  report: (message: string) => void,
  signal?: AbortSignal
): Promise<T> {
  if (signal?.aborted) {
    if ('password' in request) request.password = '';
    throw new PortabilityError('cancelled');
  }
  return await new Promise<T>((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('./walletPortability.worker.ts', import.meta.url), {
        type: 'module',
      });
    } catch {
      if ('password' in request) request.password = '';
      reject(new PortabilityError('storage'));
      return;
    }
    let pending: PortabilityRequest | undefined = { ...request };
    if ('password' in request) request.password = '';
    let ready = false;
    const cleanup = () => {
      pending = undefined;
      worker.onmessage = null;
      worker.onerror = null;
      signal?.removeEventListener('abort', cancel);
      worker.terminate();
    };
    const cancel = () => {
      // WebKit can crash if terminate() interrupts a module import. Discard
      // the request immediately and close the idle worker when it is ready.
      pending = undefined;
      if (ready) cleanup();
      reject(new PortabilityError('cancelled'));
    };
    signal?.addEventListener('abort', cancel, { once: true });
    worker.onmessage = ({ data }) => {
      if (data.type === 'ready') {
        if (ready) return;
        ready = true;
        if (!pending) return cleanup();
        try {
          worker.postMessage(pending);
          pending = undefined;
        } catch {
          cleanup();
          reject(new PortabilityError('storage'));
        }
        return;
      }
      if (data.type === 'progress') {
        report(data.message);
        return;
      }
      cleanup();
      if (data.type === 'error') {
        reject(new PortabilityError(data.code as PortabilityErrorCode, data.detail));
      } else resolve(data.result as T);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      cleanup();
      reject(new PortabilityError('storage'));
    };
  });
}

/** Binary IPC avoids JSON arrays. Rust owns the chooser and atomic file write. */
export async function saveWalletArchive(bytes: ArrayBuffer, encrypted: boolean): Promise<boolean> {
  try {
    return await invoke<boolean>('save_wallet_archive', new Uint8Array(bytes), {
      headers: { 'x-wallet-archive-format': encrypted ? 'brc39' : 'brc38' },
    });
  } catch {
    // A lost response does not establish whether the file was written.
    throw new PortabilityError('save');
  }
}
