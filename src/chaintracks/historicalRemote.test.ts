import { Beef, MerklePath, Transaction } from '@bsv/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { LocalChaintracksManager } from './localChaintracks';

// Public single-transaction block 1. Rebuild a fresh AtomicBEEF with the SDK so
// no customer transaction, wallet state or stubbed validation is needed.
const historical = {
  hash: '00000000839a8e6886ab5951d76f411475428afc90947ee320161bbf18eb6048',
  height: 1,
  version: 1,
  merkleroot: '0e3e2357e806b6cdb1f70b54c3a3a17b6714ee1f0e68bebb44a74b1efd512098',
  time: 1231469665,
  nonce: 2573394689,
  bits: '1d00ffff',
  previousblockhash: '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f',
  confirmations: 969195,
};

// A later valid public header in the mocked tip window.
const tip = {
  hash: '000000000000000004a9f6db0bd94c161f6e87187f983e6256b3a22bd905ccb7',
  height: 969195,
  version: 704643072,
  merkleroot: '5ffd908468e7584fa2d502fe96635d2676a0d5f847dfadb4df9a4e3d939821c7',
  time: 1790877954,
  nonce: 3106106361,
  bits: '1825606c',
  previousblockhash: '00000000000000001217936789d3e4de2c4b11869a6676ee436e9e42ade70a19',
  confirmations: 1,
  size: 11493912,
  versionHex: '2a000000',
  mediantime: 1790872282,
  difficulty: 29416625376.72755,
  chainwork: '0000000000000000000000000000000000000000016eab8193c1a7a23e444a9a',
  nextblockhash: '',
  nTx: 0,
  num_tx: 3991,
};

function historicalProof() {
  const tx = Transaction.fromHex(
    '0100000001' + '00'.repeat(32) + 'ffffffff0704ffff001d0104ffffffff0100f2052a01000000434104' +
    '96b538e853519c726a2c91e61ec11600ae1390813a627c66fb8be7947be63c52' +
    'da7589379515d4e0a604f8141781e62294721166bf621e73a82cbf2342c858eeac00000000'
  );
  expect(tx.id('hex')).toBe(historical.merkleroot);
  tx.merklePath = MerklePath.fromCoinbaseTxidAndHeight(tx.id('hex'), historical.height);
  const beef = new Beef();
  beef.mergeTransaction(tx);
  return Beef.fromBinaryStrict(beef.toBinaryAtomic(tx.id('hex')));
}

const base = 'https://api.whatsonchain.com/v1/bsv/main/block';
async function remote(reply: () => Response = () => Response.json(historical)) {
  const request = vi.fn(async (url: string) => {
    if (url === base + '/headers') return Response.json([tip]);
    if (url === base + '/1/header' || url === base + '/969195/header') return reply();
    throw new Error('Unexpected request ' + url);
  });
  vi.stubGlobal('fetch', request);
  vi.stubGlobal('localStorage', { getItem: (): string | null => null });
  const tracker = await new LocalChaintracksManager().getChainTracker('main');
  return { tracker, request };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('remote ChainTracks proof verification', () => {
  it('accepts an SDK AtomicBEEF older than the recent header window', async () => {
    const { tracker, request } = await remote();
    const proof = historicalProof();
    expect(proof.isAtomic()).toBe(true);
    expect(proof.isValid()).toBe(true);
    expect(await proof.verify(tracker)).toBe(true);
    expect(request.mock.calls.map(([url]) => url)).toEqual([base + '/1/header']);
  });

  it('accepts a matching tip with one height lookup', async () => {
    const { tracker, request } = await remote(() => Response.json(tip));
    expect(await tracker.isValidRootForHeight(tip.merkleroot, tip.height)).toBe(true);
    expect(request.mock.calls.map(([url]) => url)).toEqual([base + '/969195/header']);
  });

  it('does not ask another provider to overrule a mismatch', async () => {
    const { tracker, request } = await remote();
    expect(await tracker.isValidRootForHeight(tip.merkleroot, historical.height)).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('shares only an in-flight lookup, never a cached verdict after a tip change', async () => {
    const { tracker, request } = await remote();
    expect(await Promise.all([
      tracker.isValidRootForHeight(historical.merkleroot, 1),
      tracker.isValidRootForHeight(tip.merkleroot, 1),
    ])).toEqual([true, false]);
    expect(request).toHaveBeenCalledTimes(1);
    request.mockResolvedValueOnce(Response.json({ ...historical, confirmations: -1 }));
    await expect(tracker.isValidRootForHeight(historical.merkleroot, 1)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('rejects a truncated AtomicBEEF before requesting a header', async () => {
    const { request } = await remote();
    const bytes = historicalProof().toBinaryAtomic(historical.merkleroot);
    expect(() => Beef.fromBinaryStrict(bytes.slice(0, -1))).toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it('rejects malformed proof inputs without a network request', async () => {
    const { tracker, request } = await remote();
    expect(await tracker.isValidRootForHeight('not a root', 1)).toBe(false);
    for (const height of [-1, 0.5, NaN, 2 ** 31]) {
      expect(await tracker.isValidRootForHeight(historical.merkleroot, height)).toBe(false);
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('distinguishes missing service evidence from an invalid proof', async () => {
    const { tracker, request } = await remote(() => new Response(null, { status: 503 }));
    await expect(historicalProof().verify(tracker)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['wrong height', tip],
    ['altered hash', { ...historical, hash: '00'.repeat(32) }],
    ['inactive branch', { ...historical, confirmations: -1 }],
  ])('refuses a header with %s', async (_, header) => {
    const { tracker, request } = await remote(() => Response.json(header));
    await expect(historicalProof().verify(tracker)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  });
});
