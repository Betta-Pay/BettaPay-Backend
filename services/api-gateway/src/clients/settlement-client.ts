import { propagateTracingHeaders } from '@bettapay/validation';
import { defaultInterServiceMetrics, type InterServiceMetrics } from './inter-service-metrics.js';

type IncomingHeaders = Record<string, string | string[] | undefined>;

interface MinimalLogger {
  warn: (obj: unknown, msg?: string) => void;
}

export interface SettlementClientOptions {
  baseUrl: string;
  serviceToken?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  logger?: MinimalLogger;
  metrics?: InterServiceMetrics;
}

export interface SettlementClientResult {
  status: number;
  body: unknown;
  contentType: string;
}

export interface SettlementClient {
  createSettlement(
    payload: unknown,
    incomingHeaders?: IncomingHeaders
  ): Promise<SettlementClientResult>;
  bulkSettlement(
    payload: unknown,
    incomingHeaders?: IncomingHeaders
  ): Promise<SettlementClientResult>;
  retrySettlement(
    id: string,
    incomingHeaders?: IncomingHeaders
  ): Promise<SettlementClientResult>;
  getBatchStatus(
    batchId: string,
    incomingHeaders?: IncomingHeaders
  ): Promise<SettlementClientResult>;
  reconcile(
    query: Record<string, string | undefined>,
    incomingHeaders?: IncomingHeaders
  ): Promise<SettlementClientResult>;
}

export const DEFAULT_SETTLEMENT_TIMEOUT_MS = 30_000;

export class SettlementEngineUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SettlementEngineUnavailableError';
  }
}

export function createSettlementClient(options: SettlementClientOptions): SettlementClient {
  const {
    baseUrl,
    serviceToken,
    timeoutMs = DEFAULT_SETTLEMENT_TIMEOUT_MS,
    fetchImpl = fetch,
    logger,
    metrics = defaultInterServiceMetrics,
  } = options;

  const root = baseUrl.replace(/\/+$/, '');
  const authHeaders: Record<string, string> = serviceToken
    ? { 'x-service-token': serviceToken }
    : {};

  const TARGET = 'settlement-engine';

  async function request(
    method: 'GET' | 'POST',
    path: string,
    endpoint: string,
    opts: {
      payload?: unknown;
      query?: Record<string, string | undefined>;
      incomingHeaders?: IncomingHeaders;
    } = {}
  ): Promise<SettlementClientResult> {
    const { payload, query, incomingHeaders = {} } = opts;

    let url = `${root}${path}`;
    if (query) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) params.set(key, value);
      }
      const qs = params.toString();
      if (qs) url += `?${qs}`;
    }

    const rawIdempotencyKey = incomingHeaders['idempotency-key'];
    const idempotencyKey = Array.isArray(rawIdempotencyKey) ? rawIdempotencyKey[0] : rawIdempotencyKey;
    const headers = propagateTracingHeaders(incomingHeaders, {
      ...authHeaders,
      ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = Date.now();

    try {
      const response = await fetchImpl(url, {
        method,
        headers,
        ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
        signal: controller.signal,
      });

      const durationSeconds = (Date.now() - startedAt) / 1000;
      const statusCode = String(response.status);

      metrics.duration.observe({ target_service: TARGET, endpoint, status_code: statusCode }, durationSeconds);

      if (!response.ok) {
        metrics.failures.inc({ target_service: TARGET, endpoint, status_code: statusCode });
      }

      const contentType = response.headers.get('content-type') ?? '';
      let body: unknown;
      let effectiveContentType = contentType || 'application/json';

      if (contentType.includes('application/json')) {
        try {
          body = typeof response.json === 'function' ? await response.json() : JSON.parse(await response.text());
        } catch {
          let rawText = '';
          try {
            rawText = typeof response.text === 'function' ? await response.text() : '';
          } catch {
            rawText = '';
          }
          body = {
            error: {
              code: 'UPSTREAM_ERROR',
              message: rawText || `Upstream returned status ${response.status}`,
            },
          };
          effectiveContentType = 'application/json';
        }
      } else {
        let rawText = '';
        try {
          rawText = typeof response.text === 'function' ? await response.text() : '';
        } catch {
          rawText = '';
        }
        if (!response.ok) {
          body = {
            error: {
              code: 'UPSTREAM_ERROR',
              message: rawText || `Upstream returned status ${response.status}`,
            },
          };
          effectiveContentType = 'application/json';
        } else {
          body = rawText;
        }
      }

      return { status: response.status, body, contentType: effectiveContentType };
    } catch (err) {
      const durationSeconds = (Date.now() - startedAt) / 1000;
      const isTimeout = err instanceof Error && err.name === 'AbortError';
      const statusCode = isTimeout ? 'timeout' : 'network_error';

      metrics.failures.inc({ target_service: TARGET, endpoint, status_code: statusCode });
      metrics.duration.observe({ target_service: TARGET, endpoint, status_code: statusCode }, durationSeconds);

      logger?.warn({ err }, 'settlement-client: settlement-engine request failed');
      throw new SettlementEngineUnavailableError(
        err instanceof Error ? err.message : 'settlement-engine unavailable'
      );
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    createSettlement(payload, incomingHeaders) {
      return request('POST', '/api/settlements', '/api/settlements', { payload, incomingHeaders });
    },
    bulkSettlement(payload, incomingHeaders) {
      return request('POST', '/api/settlements/bulk', '/api/settlements/bulk', { payload, incomingHeaders });
    },
    retrySettlement(id, incomingHeaders) {
      return request('POST', `/api/settlements/${encodeURIComponent(id)}/retry`, '/api/settlements/:id/retry', { incomingHeaders });
    },
    getBatchStatus(batchId, incomingHeaders) {
      return request('GET', `/api/settlements/batch/${encodeURIComponent(batchId)}/status`, '/api/settlements/batch/:batchId/status', { incomingHeaders });
    },
    reconcile(query, incomingHeaders) {
      return request('GET', '/api/settlements/reconcile', '/api/settlements/reconcile', { query, incomingHeaders });
    },
  };
}
