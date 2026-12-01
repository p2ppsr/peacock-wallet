import type { WalletAction } from '@bsv/sdk'

/** Exact network fee requires the wallet's complete input and output amounts. */
export function walletActionFee({ inputs, outputs }: Pick<WalletAction, 'inputs' | 'outputs'>): number | undefined {
  if (!inputs?.length || !outputs?.length) return undefined
  const amountsIn = inputs.map(input => input.sourceSatoshis)
  const amountsOut = outputs.map(output => output.satoshis)
  if ([...amountsIn, ...amountsOut].some(amount => !Number.isSafeInteger(amount) || amount < 0)) return undefined
  const sum = (amounts: number[]) => amounts.reduce((total, amount) => total + amount, 0)
  const totalIn = sum(amountsIn)
  const totalOut = sum(amountsOut)
  return Number.isSafeInteger(totalIn) && Number.isSafeInteger(totalOut) && totalIn >= totalOut
    ? totalIn - totalOut
    : undefined
}
