import { z } from 'zod';

// Extend this array to support new currencies
export const CurrencyCode = z.enum(['USDC', 'EURT', 'NGN']);

export type CurrencyCode = z.infer<typeof CurrencyCode>;

// #1257: single canonical source for every package (previously
// settlement-properties.ts kept its own, disagreeing copy: EURT: 6 vs this
// file's 7, and included XLM, which this map omitted entirely).
/** Maximum decimal places per supported asset. */
export const ASSET_DECIMALS: Record<string, number> = {
  USDC: 7,
  EURT: 6,
  XLM: 7,
  NGN: 2,
};

/**
 * Validate that an amount string does not exceed the asset's decimal precision.
 * Returns true if valid, false if the amount has too many decimals for the asset.
 */
export function validateAmountPrecision(amount: string, asset: string): boolean {
  const decimals = ASSET_DECIMALS[asset];
  if (decimals === undefined) return false;
  const parts = amount.split('.');
  if (parts.length === 1) return true;
  return parts[1].length <= decimals;
}
