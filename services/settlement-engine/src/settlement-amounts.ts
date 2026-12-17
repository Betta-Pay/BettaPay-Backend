/**
 * settlement-amounts.ts
 *
 * Pure precision-arithmetic helpers for settlement fee calculations.
 * No I/O, no environment dependencies — safe to import in tests.
 *
 * Precision strategy
 * ──────────────────
 * BigNumber.js is used for all arithmetic with ROUND_DOWN to ensure
 * fees are never over-charged due to rounding. All amounts are
 * returned as full-precision decimal strings, preserving the number
 * of decimal places present in the original input.
 *
 * Volume-based fee discounts (#323)
 * ──────────────────────────────────
 * Callers may supply a `monthlyVolume` (USD gross settled in the current
 * calendar month) and a list of discount tiers. The highest-matching
 * tier's `discountBps` is subtracted from the base `feeBps`. The
 * effective fee is clamped to [0, feeBps] so it can never go negative.
 */

import BigNumber from "bignumber.js";
import type { Amount } from "@bettapay/shared-types";
import { feeSnapshotSchema, FeeRule } from "@bettapay/validation";
import type { FeeScheduleItem } from "@bettapay/validation";
import {
  ASSET_PRECISION_MAPPINGS,
  assertSettlementInvariants,
} from "./settlement-properties.js";

// Always round DOWN (conservative/banker-safe), never use scientific notation
BigNumber.config({
  ROUNDING_MODE: BigNumber.ROUND_DOWN,
  EXPONENTIAL_AT: [-20, 40],
});

/**
 * Fee algorithm version constant (#482).
 * Bump this when the fee computation logic changes so audits can
 * distinguish pre/post-change snapshots.
 */
export const FEE_VERSION = '1.0' as const;
export type FeeVersion = typeof FEE_VERSION;

/**
 * Maximum allowed settlement amount in whole currency units (#481).
 * The per-asset cap is derived as: MAX_SETTLEMENT_BASE_UNITS × 10^decimals.
 */
export const MAX_SETTLEMENT_BASE_UNITS = "100000000"; // 10^8

/** Legacy absolute cap used when asset is unknown (10^15). */
export const MAX_SETTLEMENT_AMOUNT = "1000000000000000";

/** Thrown when a settlement gross amount exceeds MAX_SETTLEMENT_AMOUNT. */
export class SettlementAmountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettlementAmountError";
  }
}

export interface DiscountTier {
  /** Minimum monthly gross volume (USD/USDC) that activates this tier. */
  volumeUsd: number;
  /** Discount to subtract from the base feeBps. */
  discountBps: number;
}

export interface SettlementAmounts {
  /** Exact original input — no rounding applied */
  grossAmount: Amount;
  /** Fee deducted from gross, rounded DOWN to input decimal places */
  feeAmount: Amount;
  /** grossAmount − feeAmount, same decimal places as input */
  netAmount: Amount;
  /** Fee audit snapshot for forensic analysis (#330) */
  feeSnapshot: FeeAuditSnapshot;
}

export interface FeeAuditSnapshot {
  feeBpsApplied: number;
  maxFeeBpsApplied: number;
  discountApplied: number;
  monthlyVolumeAtTime: number;
  feeVersion: string;
  capApplied?: boolean;
  uncappedFee?: string;
}

export interface FeeConfig {
  feeBps: number;
  maxFeeBps?: number;
  maxFeeThreshold?: string;
}

/** Merchant-configured fee caps enforced by computeSettlementAmounts. */
export interface FeeCaps {
  /** Upper bound on the effective fee rate (bps), applied after discounts. */
  maxFeeBps?: number;
  /** Upper bound on the absolute fee amount (decimal string, asset units). */
  maxFeeThreshold?: string;
}

/**
 * Returns the maximum settlement amount (as a decimal string) for a given
 * asset, derived from its decimal precision (#481).
 *
 * For a 7-decimal asset like USDC: 10^8 × 10^7 = 10^15
 * For a 2-decimal asset like NGN:  10^8 × 10^2 = 10^10
 *
 * Falls back to MAX_SETTLEMENT_AMOUNT when the asset is unknown.
 */
export function getMaxSettlementAmountForAsset(asset?: string): string {
  if (!asset) return MAX_SETTLEMENT_AMOUNT;
  const normalized = asset.toUpperCase();
  const config = ASSET_PRECISION_MAPPINGS[normalized];
  // Unknown assets fall back to the legacy absolute cap — a made-up precision
  // must never silently lower (or raise) the limit.
  if (!config) return MAX_SETTLEMENT_AMOUNT;
  const decimals = config.decimals;
  return new BigNumber(MAX_SETTLEMENT_BASE_UNITS)
    .multipliedBy(new BigNumber(10).pow(decimals))
    .toFixed(0);
}

/**
 * Resolve the discount (in bps) for a given monthly volume.
 *
 * Tiers are evaluated in descending `volumeUsd` order; the first tier
 * whose threshold is ≤ `monthlyVolume` wins. Returns 0 when no tier
 * matches.
 *
 * @param monthlyVolume Merchant's gross volume for the current month (USD).
 * @param tiers Discount tier list from `FEE_DISCOUNT_TIERS` env var.
 */
export function resolveVolumeDiscount(
  monthlyVolume: number,
  tiers: DiscountTier[],
): number {
  if (tiers.some((tier) => !Number.isFinite(tier.discountBps) || tier.discountBps < 0)) {
    throw new SettlementAmountError('discountBps must be finite and non-negative');
  }
  if (tiers.length === 0 || monthlyVolume <= 0) return 0;

  // Sort descending by volumeUsd so the highest applicable tier wins
  const sorted = [...tiers].sort((a, b) => b.volumeUsd - a.volumeUsd);
  for (const tier of sorted) {
    if (monthlyVolume >= tier.volumeUsd) {
      return tier.discountBps;
    }
  }
  return 0;
}

/**
 * Computes fee and net amounts with full decimal precision using BigNumber.
 * Supports optional maximum fee caps for high-value settlements.
 *
 * Invariants (must hold for every valid non-negative gross amount and
 * feeBps in [0, 10000]):
 * - `feeAmount + netAmount === grossAmount` (exact decimal equality)
 * - `feeAmount >= 0` and `netAmount <= grossAmount` (never a negative fee)
 * - `feeAmount` has at most as many decimal places as `grossAmount`
 * - When `feeBps === 0`, `feeAmount` is zero with the input's decimal places
 * - ROUND_DOWN: `feeAmount <= grossAmount * feeBps / 10000` (never overcharge)
 * - Effective fee is clamped to [0, feeBps] (discount never produces negative fee)
 *
 * @param grossAmountStr Validated numeric string from the request body.
 * @param feeBps Base fee in basis points (e.g. 100 = 1%).
 * @param monthlyVolume Merchant's gross volume for the current calendar month (USD).
 * Defaults to 0 (no discount applied).
 * @param discountTiers Volume-discount tier list from `FEE_DISCOUNT_TIERS`.
 * Defaults to [] (no tiers, no discount).
 * @param asset Optional asset code for per-asset max validation (#481).
 * @param feeCaps Optional merchant fee caps. `maxFeeBps` limits the effective
 * rate (after discounts); `maxFeeThreshold` limits the absolute fee amount.
 * When either cap reduces the fee, the snapshot records `capApplied` and the
 * `uncappedFee` that would otherwise have been charged.
 * @returns { grossAmount, feeAmount, netAmount, feeSnapshot }
 */
export function computeSettlementAmounts(
  grossAmountStr: Amount,
  feeBps: number,
  monthlyVolume = 0,
  discountTiers: DiscountTier[] = [],
  asset?: string,
  feeCaps: FeeCaps = {},
): SettlementAmounts {
  const gross = new BigNumber(grossAmountStr);
  if (!gross.isFinite() || !gross.isGreaterThan(0)) {
    throw new SettlementAmountError('Settlement amount must be finite and greater than zero');
  }

  // Guard: reject amounts that exceed the maximum allowed settlement amount (#481).
  // Per-asset cap is derived from the asset's decimal precision.
  const effectiveMax = getMaxSettlementAmountForAsset(asset);
  if (gross.isGreaterThan(effectiveMax)) {
    throw new SettlementAmountError(
      `Settlement amount ${grossAmountStr} exceeds maximum allowed (${effectiveMax}) for asset ${asset ?? 'unknown'}`,
    );
  }

  // Resolve volume-based discount and clamp to [0, feeBps]
  const discountBps = Math.min(
    resolveVolumeDiscount(monthlyVolume, discountTiers),
    feeBps,
  );
  const discountedFeeBps = Math.max(0, feeBps - discountBps);

  // Preserve the same decimal places as the original input string.
  const inputDecimals = (grossAmountStr.split(".")[1] ?? "").length;

  // fee = gross × bps / 10 000 (rounded DOWN to preserve net accuracy)
  const uncappedFeeStr = gross
    .multipliedBy(discountedFeeBps)
    .dividedBy(10_000)
    .toFixed(inputDecimals, BigNumber.ROUND_DOWN);

  // Enforce merchant fee caps. maxFeeBps limits the effective rate;
  // maxFeeThreshold limits the absolute fee amount.
  let effectiveFeeBps = discountedFeeBps;
  let capApplied = false;
  const { maxFeeBps, maxFeeThreshold } = feeCaps;
  if (maxFeeBps !== undefined && effectiveFeeBps > maxFeeBps) {
    effectiveFeeBps = Math.max(0, maxFeeBps);
    capApplied = true;
  }

  let feeStr = gross
    .multipliedBy(effectiveFeeBps)
    .dividedBy(10_000)
    .toFixed(inputDecimals, BigNumber.ROUND_DOWN);

  if (maxFeeThreshold !== undefined) {
    const threshold = new BigNumber(maxFeeThreshold);
    if (!threshold.isFinite() || threshold.isNegative()) {
      throw new SettlementAmountError(
        `Invalid maxFeeThreshold: ${maxFeeThreshold}`,
      );
    }
    if (new BigNumber(feeStr).isGreaterThan(threshold)) {
      feeStr = threshold.toFixed(inputDecimals, BigNumber.ROUND_DOWN);
      capApplied = true;
    }
  }

  const netStr = gross.minus(feeStr).toFixed(inputDecimals);

  const feeSnapshot: FeeAuditSnapshot = {
    feeBpsApplied: effectiveFeeBps,
    maxFeeBpsApplied: feeBps,
    discountApplied: discountBps,
    monthlyVolumeAtTime: monthlyVolume,
    feeVersion: FEE_VERSION,
    ...(capApplied ? { capApplied: true, uncappedFee: uncappedFeeStr } : {}),
  };

  // Validate fee snapshot against schema (#625)
  const validationResult = feeSnapshotSchema.safeParse(feeSnapshot);
  if (!validationResult.success) {
    throw new SettlementAmountError(
      `Invalid fee snapshot: ${validationResult.error.message}`,
    );
  }

  const result: SettlementAmounts = {
    grossAmount: grossAmountStr, // exact original — zero rounding
    feeAmount: feeStr as Amount,
    netAmount: netStr as Amount,
    feeSnapshot,
  };

  assertSettlementInvariants({
    grossAmount: result.grossAmount,
    feeAmount: result.feeAmount,
    netAmount: result.netAmount,
    feeBps,
  });

  return result;
}

/**
 * Computes the applicable fee BPS for a given asset based on fee schedules.
 * Falls back to defaultBps if no matching schedule is found.
 *
 * @param asset The asset code (e.g., 'USDC', 'EURT')
 * @param feeSchedules Array of fee schedule items [{ asset, bps }]
 * @param defaultBps Default fee BPS to use if no schedule matches
 * @returns The applicable fee BPS for the asset
 */
export function resolveFeeBpsForAsset(
  asset: string,
  feeSchedules: FeeScheduleItem[] | undefined,
  defaultBps: number,
): number {
  if (!feeSchedules || feeSchedules.length === 0) {
    return defaultBps;
  }
  const schedule = feeSchedules.find((s) => s.asset === asset);
  return schedule ? schedule.bps : defaultBps;
}

/**
 * Computes fee and net amounts with full decimal precision using BigNumber,
 * resolving the fee BPS from fee schedules based on the asset.
 *
 * @param grossAmountStr Validated numeric string from the request body.
 * @param asset The asset code (e.g., 'USDC', 'EURT')
 * @param feeSchedules Array of fee schedule items [{ asset, bps }]
 * @param defaultBps Default fee BPS to use if no schedule matches
 * @returns { grossAmount, feeAmount, netAmount } as full-precision strings.
 */
export function computeSettlementAmountsWithSchedule(
  grossAmountStr: Amount,
  asset: string,
  feeSchedules: FeeScheduleItem[] | undefined,
  defaultBps: number,
): SettlementAmounts {
  const feeBps = resolveFeeBpsForAsset(asset, feeSchedules, defaultBps);
  return computeSettlementAmounts(grossAmountStr, feeBps, 0, [], asset);
}

export interface ReconcileRecordLike {
  id: string;
  grossAmount?: unknown;
  totalAmount?: unknown;
  feeAmount?: unknown;
  netAmount?: unknown;
  [key: string]: unknown;
}

export interface ReconcileDiffResult {
  matchedIds: Set<string>;
  mismatched: Array<{
    id: string;
    ledger: {
      grossAmount?: unknown;
      feeAmount?: unknown;
      netAmount?: unknown;
    };
    expected: {
      grossAmount?: unknown;
      feeAmount?: unknown;
      netAmount?: unknown;
    };
    diffs: string[];
  }>;
}

/**
 * Reconciles local ledger settlements against expected gateway records.
 * Derives matchedIds from reconciliation rows whose ledger and expected amounts agree.
 * Derives mismatched from rows whose ledger and expected amounts differ.
 */
export function computeReconciliationDiff(
  localRecords: ReconcileRecordLike[],
  gatewayRecords: ReconcileRecordLike[],
): ReconcileDiffResult {
  const localMap = new Map<string, ReconcileRecordLike>();
  for (const r of localRecords) {
    localMap.set(r.id, r);
  }

  const gatewayMap = new Map<string, ReconcileRecordLike>();
  for (const r of gatewayRecords) {
    gatewayMap.set(r.id, r);
  }

  const parseBN = (val: unknown): BigNumber => {
    const bn = new BigNumber((val as string) ?? 0);
    return bn.isFinite() ? bn : new BigNumber(0);
  };

  const matchedIds = new Set<string>();
  const mismatched: ReconcileDiffResult['mismatched'] = [];

  for (const [id, localRec] of localMap) {
    const gatewayRec = gatewayMap.get(id);
    if (!gatewayRec) continue;

    const ledgerGross = parseBN(localRec.grossAmount ?? localRec.totalAmount);
    const ledgerFee = parseBN(localRec.feeAmount);
    const ledgerNet = parseBN(localRec.netAmount);

    const expectedGross = parseBN(gatewayRec.grossAmount ?? gatewayRec.totalAmount);
    const expectedFee = parseBN(gatewayRec.feeAmount);
    const expectedNet = parseBN(gatewayRec.netAmount);

    const amountsAgree =
      ledgerGross.isEqualTo(expectedGross) &&
      ledgerFee.isEqualTo(expectedFee) &&
      ledgerNet.isEqualTo(expectedNet);

    if (amountsAgree) {
      matchedIds.add(id);
    } else {
      const diffs: string[] = [];
      if (!ledgerGross.isEqualTo(expectedGross)) diffs.push('grossAmount');
      if (!ledgerFee.isEqualTo(expectedFee)) diffs.push('feeAmount');
      if (!ledgerNet.isEqualTo(expectedNet)) diffs.push('netAmount');

      mismatched.push({
        id,
        ledger: {
          grossAmount: localRec.grossAmount ?? localRec.totalAmount,
          feeAmount: localRec.feeAmount,
          netAmount: localRec.netAmount,
        },
        expected: {
          grossAmount: gatewayRec.grossAmount ?? gatewayRec.totalAmount,
          feeAmount: gatewayRec.feeAmount,
          netAmount: gatewayRec.netAmount,
        },
        diffs,
      });
    }
  }

  return { matchedIds, mismatched };
}

/**
 * Returns the start of the current UTC day (00:00:00.000Z) so daily settlement
 * volume limits are evaluated consistently regardless of host timezone (#1229).
 */
export function getUtcDayStart(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0));
}

export interface MerchantEligibilityInput {
  id?: unknown;
  deletedAt?: unknown;
  kycStatus?: unknown;
  settings?: unknown;
  [key: string]: unknown;
}

export interface MerchantValidationFailure {
  ok: false;
  statusCode: number;
  code: string;
  message: string;
}

export interface MerchantValidationSuccess {
  ok: true;
  baseFeeBps: number;
  settings: {
    feeBps: number;
    maxFeeBps?: number;
    maxFeeThreshold?: string;
    webhookUrl?: string | null;
    minSettlementAmount?: string;
    maxSettlementAmount?: string;
    dailySettlementLimit?: string;
    feeSchedules?: FeeScheduleItem[];
    [key: string]: unknown;
  };
}

/**
 * Shared merchant eligibility & fee configuration check for both single and bulk
 * settlement creation endpoints (#1229).
 */
export function validateMerchantForSettlement(
  merchant: MerchantEligibilityInput | null | undefined,
): MerchantValidationFailure | MerchantValidationSuccess {
  if (!merchant) {
    return { ok: false, statusCode: 404, code: 'NOT_FOUND', message: 'Merchant not found' };
  }
  if (merchant.deletedAt) {
    return { ok: false, statusCode: 422, code: 'VALIDATION_ERROR', message: 'Merchant is deleted' };
  }
  if (merchant.kycStatus === 'rejected') {
    return { ok: false, statusCode: 403, code: 'MERCHANT_SUSPENDED', message: 'Merchant is suspended' };
  }

  const parsedFeeRule = FeeRule.passthrough().safeParse(merchant.settings);
  if (!parsedFeeRule.success) {
    return {
      ok: false,
      statusCode: 422,
      code: 'VALIDATION_ERROR',
      message: 'Merchant has no fee configuration',
    };
  }

  const rawSettings = parsedFeeRule.data as Record<string, unknown>;
  return {
    ok: true,
    baseFeeBps: parsedFeeRule.data.feeBps,
    settings: {
      ...rawSettings,
      feeBps: parsedFeeRule.data.feeBps,
      maxFeeBps: rawSettings.maxFeeBps as number | undefined,
      maxFeeThreshold: rawSettings.maxFeeThreshold as string | undefined,
      webhookUrl: (rawSettings.webhookUrl as string | null | undefined) ?? null,
      minSettlementAmount: rawSettings.minSettlementAmount as string | undefined,
      maxSettlementAmount: rawSettings.maxSettlementAmount as string | undefined,
      dailySettlementLimit: rawSettings.dailySettlementLimit as string | undefined,
      feeSchedules: Array.isArray(rawSettings.feeSchedules)
        ? (rawSettings.feeSchedules as FeeScheduleItem[])
        : undefined,
    },
  };
}

export interface ValidateSettlementItemInput {
  amount: string;
  asset: string;
  supportedAssets?: readonly string[] | Set<string>;
  settings: MerchantValidationSuccess['settings'];
  currentDailyTotal: number;
  runningBatchTotal?: number;
  envDailyLimit: number;
  monthlyVolume: number;
  discountTiers: DiscountTier[];
}

export type ValidateSettlementItemResult =
  | {
      ok: false;
      statusCode: number;
      code: string;
      reason: string;
      details?: Record<string, unknown>;
    }
  | {
      ok: true;
      feeBps: number;
      amounts: SettlementAmounts;
      numericAmount: number;
    };

/**
 * Shared item-level validation enforcing SupportedAsset, positive finite amount,
 * min/max limits, effective daily limit (merchant + global env), feeSchedules,
 * and BigNumber fee computation across single and bulk endpoints (#1229).
 */
export function validateAndComputeSettlementItem(
  input: ValidateSettlementItemInput,
): ValidateSettlementItemResult {
  const {
    amount,
    asset,
    supportedAssets,
    settings,
    currentDailyTotal,
    runningBatchTotal = 0,
    envDailyLimit,
    monthlyVolume,
    discountTiers,
  } = input;

  if (!amount || !asset) {
    return {
      ok: false,
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      reason: 'amount and asset are required',
    };
  }

  const normalizedAsset = asset.trim().toUpperCase();
  const isSupported = supportedAssets
    ? (Array.isArray(supportedAssets)
        ? supportedAssets.some((a) => a.toUpperCase() === normalizedAsset)
        : (supportedAssets as Set<string>).has(normalizedAsset))
    : Boolean(ASSET_PRECISION_MAPPINGS[normalizedAsset]);

  if (!isSupported) {
    return {
      ok: false,
      statusCode: 422,
      code: 'VALIDATION_ERROR',
      reason: `Unsupported settlement asset: ${asset}`,
    };
  }

  const grossBN = new BigNumber(amount);
  if (!grossBN.isFinite() || grossBN.isLessThanOrEqualTo(0)) {
    return {
      ok: false,
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      reason: 'amount must be > 0',
    };
  }

  if (settings.minSettlementAmount) {
    const minBN = new BigNumber(settings.minSettlementAmount);
    if (minBN.isFinite() && grossBN.isLessThan(minBN)) {
      return {
        ok: false,
        statusCode: 422,
        code: 'VALIDATION_ERROR',
        reason: `Settlement amount ${amount} is below minimum ${settings.minSettlementAmount}`,
      };
    }
  }

  if (settings.maxSettlementAmount) {
    const maxBN = new BigNumber(settings.maxSettlementAmount);
    if (maxBN.isFinite() && grossBN.isGreaterThan(maxBN)) {
      return {
        ok: false,
        statusCode: 422,
        code: 'VALIDATION_ERROR',
        reason: `Settlement amount ${amount} exceeds maximum ${settings.maxSettlementAmount}`,
      };
    }
  }

  const numericAmount = grossBN.toNumber();
  const merchantDailyLimit = settings.dailySettlementLimit
    ? Number(settings.dailySettlementLimit)
    : undefined;
  const effectiveDailyLimit =
    merchantDailyLimit !== undefined && Number.isFinite(merchantDailyLimit) && merchantDailyLimit > 0
      ? Math.min(merchantDailyLimit, envDailyLimit)
      : envDailyLimit;

  if (currentDailyTotal + runningBatchTotal + numericAmount > effectiveDailyLimit) {
    return {
      ok: false,
      statusCode: 429,
      code: 'RATE_LIMITED',
      reason: 'Daily settlement volume limit exceeded',
      details: {
        current: currentDailyTotal + runningBatchTotal,
        requested: numericAmount,
        limit: effectiveDailyLimit,
      },
    };
  }

  const effectiveFeeBps = resolveFeeBpsForAsset(asset, settings.feeSchedules, settings.feeBps);

  try {
    const amounts = computeSettlementAmounts(
      amount as Amount,
      effectiveFeeBps,
      monthlyVolume,
      discountTiers,
      asset,
    );
    return {
      ok: true,
      feeBps: effectiveFeeBps,
      amounts,
      numericAmount,
    };
  } catch (error) {
    if (error instanceof SettlementAmountError) {
      return {
        ok: false,
        statusCode: 422,
        code: 'VALIDATION_ERROR',
        reason: error.message,
      };
    }
    throw error;
  }
}

