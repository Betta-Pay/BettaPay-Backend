import type { Job } from 'bullmq';

export const DOMAIN_EVENTS_QUEUE = 'domain-events';

export interface PaymentCreatedEvent {
  type: 'payment.created';
  id: string;
  merchantId?: string;
  amount?: unknown;
  asset?: string;
  traceId?: string;
  occurredAt?: string;
}

type DomainEvent = PaymentCreatedEvent | { type?: string; traceId?: string; [key: string]: unknown };

export interface PaymentDelegate {
  upsert(args: {
    where: { id: string };
    update: Record<string, unknown>;
    create: Record<string, unknown>;
  }): Promise<unknown>;
}

/** @deprecated Alias retained for backwards compatibility with callers/tests. */
export type MirrorDelegate = PaymentDelegate;

interface Logger {
  child(bindings: Record<string, unknown>): Logger;
  info(obj: Record<string, unknown>, msg: string): void;
  warn?: (obj: Record<string, unknown>, msg: string) => void;
  debug(obj: Record<string, unknown>, msg: string): void;
}

/**
 * Builds the processor for the `domain-events` queue (#770, #1227).
 * Persists/reconciles `payment.created` events against the canonical `Payment`
 * table (`prisma.payment`) using an idempotent upsert keyed by payment `id`.
 */
export function createDomainEventProcessor(
  getPaymentDelegate: () => PaymentDelegate | undefined,
  log: Logger,
) {
  return async (job: Job<DomainEvent>): Promise<void> => {
    const data = job.data ?? {};
    const jobLog = log.child({ traceId: data.traceId });

    if (data.type !== 'payment.created' || typeof data.id !== 'string') return;

    const paymentDelegate = getPaymentDelegate();
    if (!paymentDelegate || typeof paymentDelegate.upsert !== 'function') {
      jobLog.debug({ id: data.id }, 'Payment delegate unavailable; domain event skipped');
      return;
    }

    const { id, merchantId, amount, asset } = data as PaymentCreatedEvent;
    if (!merchantId || amount === undefined || amount === null || !asset) {
      (jobLog.warn ?? jobLog.debug)(
        { id, hasMerchantId: Boolean(merchantId), hasAmount: amount != null, hasAsset: Boolean(asset) },
        'Incomplete payment.created payload; skipping canonical Payment upsert',
      );
      return;
    }

    const normalizedAmount = String(amount);
    await paymentDelegate.upsert({
      where: { id },
      update: {
        merchantId,
        amount: normalizedAmount,
        asset,
      },
      create: {
        id,
        merchantId,
        amount: normalizedAmount,
        asset,
        status: 'initiated',
      },
    });

    jobLog.info({ id, merchantId, asset }, 'Processed payment.created domain event into canonical Payment table');
  };
}
