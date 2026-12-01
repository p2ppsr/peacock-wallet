import type { WalletAction } from '@bsv/sdk'
import { describe, expect, it } from 'vitest'
import { walletActionFee } from './walletActionFee'

function action(input?: number, output?: number): Pick<WalletAction, 'inputs' | 'outputs'> {
  return {
    inputs: input === undefined ? undefined : [{ sourceSatoshis: input } as NonNullable<WalletAction['inputs']>[number]],
    outputs: output === undefined ? undefined : [{ satoshis: output } as NonNullable<WalletAction['outputs']>[number]],
  }
}

describe('wallet action network fee', () => {
  it('preserves exact zero and the fee derived from complete inputs and outputs', () => {
    expect(walletActionFee(action(25, 25))).toBe(0)
    expect(walletActionFee(action(26, 25))).toBe(1)
  })
  it('leaves missing or inconsistent evidence unavailable', () => {
    expect(walletActionFee(action(undefined, 25))).toBeUndefined()
    expect(walletActionFee(action(26, undefined))).toBeUndefined()
    expect(walletActionFee(action(25, 26))).toBeUndefined()
  })
})
