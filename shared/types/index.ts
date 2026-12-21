// Shared Type Definitions for BettaPay — single source of truth for TS types

import type { ErrorResponse } from '@bettapay/validation';
export * from '@bettapay/validation';
export type {
  HealthStatus,
  DependencyConnectionStatus,
  DependencyHealth,
  HealthResponse,
  ServiceHealthSnapshot,
  AggregatedHealthResponse,
} from '@bettapay/validation';

export type Json = string | number | boolean | null | { [key: string]: Json } | Json[];
export type ID = string;
export type Currency = string;
/** Arbitrary-precision decimal amount encoded as a numeric string, e.g. "1500.50". */
declare const amountBrand: unique symbol;
export type Amount = string & { readonly [amountBrand]: 'Amount' };
export const AMOUNT_PATTERN = /^\d+(?:\.\d+)?$/;
export function isAmount(value: unknown): value is Amount { return typeof value === 'string' && AMOUNT_PATTERN.test(value); }
export function parseAmount(value: string): Amount {
  if (!isAmount(value)) throw new TypeError('Amount must be an unsigned decimal string');
  return value;
}
/** Integer Stellar stroop amount encoded as a string, e.g. "15005000000". */
export type Stroops = string;

// Shared API response envelope (ADR-009). ErrorResponse already has the
// shape { error: { code, message, ... } }; wrapping it again as
// `{ error: ErrorResponse }` double-nests to { error: { error: {...} } },
// which disagrees with every runtime error envelope (createErrorResponse)
// and the ADR's own documented shape.
export type ApiResponse<T> =
  | { data: T }
  | ErrorResponse;

// Paginated response wrapper
export type PaginationMeta = {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasNext: boolean;
  hasPrev: boolean;
};

export type PaginatedResponse<T> = {
  data: T[];
  pagination: PaginationMeta;
};

// Single source of truth for computing pagination metadata so every list
// endpoint (settlements, events, audit log, ...) reports identical semantics.
export function buildPaginationMeta(page: number, limit: number, total: number): PaginationMeta {
  const normalizedLimit = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 1;
  const totalPages = total === 0 ? 0 : Math.ceil(total / normalizedLimit);
  return {
    page,
    limit: normalizedLimit,
    total,
    totalPages,
    hasNext: total > 0 && page < totalPages,
    hasPrev: page > 1,
  };
}
