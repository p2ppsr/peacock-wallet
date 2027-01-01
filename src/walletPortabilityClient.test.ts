import { afterEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { runPortabilityWorker, saveWalletArchive } from './walletPortabilityClient';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

afterEach(() => vi.unstubAllGlobals());

it('distinguishes cancelling the chooser from a lost save result without repeating the write', async () => {
  const write = vi.mocked(invoke);
  write.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('Lost file response'));
  await expect(saveWalletArchive(new ArrayBuffer(1), true)).resolves.toBe(false);
  await expect(saveWalletArchive(new ArrayBuffer(1), true)).rejects.toMatchObject({
    code: 'save',
    message: 'Couldn’t confirm save. Check space and folder access.',
  });
  expect(write).toHaveBeenCalledTimes(2);
});

it('clears the caller passphrase if worker construction fails', async () => {
  vi.stubGlobal('Worker', class { constructor() { throw new Error('unavailable'); } });
  const request = { type: 'export', password: 'synthetic test passphrase' } as any;
  await expect(runPortabilityWorker(request, () => {})).rejects.toMatchObject({ code: 'storage' });
  expect(request.password).toBe('');
});

it('terminates the worker and removes the abort listener after a failed transfer', async () => {
  const terminate = vi.fn();
  vi.stubGlobal('Worker', class {
    terminate = terminate;
    onmessage?: (event: MessageEvent) => void;
    constructor() {
      queueMicrotask(() => this.onmessage?.(new MessageEvent('message', { data: { type: 'ready' } })));
    }
    postMessage() { throw new DOMException('Cannot clone', 'DataCloneError'); }
  });
  const controller = new AbortController();
  const remove = vi.spyOn(controller.signal, 'removeEventListener');
  const request = { type: 'export', password: 'synthetic test passphrase' } as any;
  await expect(runPortabilityWorker(request, () => {}, controller.signal)).rejects.toMatchObject({ code: 'storage' });
  expect(request.password).toBe('');
  expect(terminate).toHaveBeenCalledOnce();
  expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  controller.abort();
  expect(terminate).toHaveBeenCalledOnce();
});

it.each(['starting', 'ready'] as const)('cancels while the worker is %s without terminating pending module imports', async phase => {
  const terminate = vi.fn();
  const postMessage = vi.fn();
  let signalReady!: () => void;
  vi.stubGlobal('Worker', class {
    terminate = terminate;
    postMessage = postMessage;
    onmessage?: (event: MessageEvent) => void;
    constructor() {
      signalReady = () => this.onmessage?.(new MessageEvent('message', { data: { type: 'ready' } }));
    }
  });
  const controller = new AbortController();
  const request = { operation: 'resume' as const, id: 'fixture', password: 'test passphrase' };
  const result = runPortabilityWorker(request, () => {}, controller.signal);
  expect(request.password).toBe('');
  expect(postMessage).not.toHaveBeenCalled();
  if (phase === 'ready') signalReady();
  controller.abort();
  await expect(result).rejects.toMatchObject({ code: 'cancelled' });
  if (phase === 'starting') {
    expect(terminate).not.toHaveBeenCalled();
    signalReady();
    expect(postMessage).not.toHaveBeenCalled();
  } else {
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({ ...request, password: 'test passphrase' });
  }
  expect(terminate).toHaveBeenCalledOnce();
});
