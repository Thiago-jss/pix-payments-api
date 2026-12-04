import {
  BadGatewayException,
  ConflictException,
  GatewayTimeoutException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { findCatalogItem } from './catalog.js';
import {
  PAYMENT_GATEWAY,
  type GatewayOutcome,
  type PaymentGateway,
} from '../ports/payment-gateway.port.js';
import {
  PAYMENT_REPOSITORY,
  type HistoryPosition,
  type ListQuery,
  type PaymentRecord,
  type PaymentRepository,
  type PaymentSummary,
} from '../ports/payment-repository.port.js';

export type CreateResult =
  /** A fresh, validated provider outcome was durably recorded. */
  | { kind: 'created'; payment: PaymentRecord }
  /** The same intent was already recorded under this key; nothing was sent. */
  | { kind: 'replayed'; payment: PaymentRecord };

export interface HistoryPage {
  payments: PaymentSummary[];
  /** Where the next page starts; null when there is none. */
  next: HistoryPosition | null;
}

const storageUnavailable = (step = 'write') =>
  new ServiceUnavailableException(
    step === 'read'
      ? 'Payment storage is temporarily unavailable'
      : 'Payment storage did not confirm the operation; retry with the same Idempotency-Key',
  );

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    @Inject(PAYMENT_REPOSITORY) private readonly records: PaymentRepository,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
  ) {}

  async create(productId: string, idempotencyKey: string): Promise<CreateResult> {
    const existing = await this.acknowledged('lookup', () =>
      this.records.findByIdempotencyKey(idempotencyKey),
    );
    if (existing) return this.replay(existing, productId);

    const item = findCatalogItem(productId);
    if (!item) throw new NotFoundException('Product not found');
    if (!this.gateway.isConfigured()) {
      this.logger.warn('Payment gateway is not configured; refusing new payment');
      throw new ServiceUnavailableException('Payment creation is temporarily unavailable');
    }

    // Only an acknowledged reservation grants permission to dispatch.
    const reserved = await this.acknowledged('reservation', () =>
      this.records.reserve({ idempotencyKey, ...item }),
    );
    if (!reserved) {
      // Another request owns this key: report what it recorded, never send.
      const winner = await this.acknowledged('lookup', () =>
        this.records.findByIdempotencyKey(idempotencyKey),
      );
      if (!winner) throw storageUnavailable();
      return this.replay(winner, productId);
    }

    const outcome = await this.dispatch(reserved);
    return this.settle(reserved.id, outcome);
  }

  async findById(id: string): Promise<PaymentRecord> {
    const payment = await this.acknowledged('read', () => this.records.findById(id));
    if (!payment) throw new NotFoundException('Payment not found');
    return payment;
  }

  /** Local records only: never contacts the gateway and never changes a payment. */
  async list(query: Omit<ListQuery, 'take'> & { limit: number }): Promise<HistoryPage> {
    const { status, after, limit } = query;
    // One extra row tells whether another page exists, without a count.
    const found = await this.acknowledged('read', () =>
      this.records.list({ status, after, take: limit + 1 }),
    );
    const payments = found.slice(0, limit);
    return { payments, next: found.length > limit ? payments[limit - 1]! : null };
  }

  private replay(existing: PaymentRecord, productId: string): CreateResult {
    if (existing.productId !== productId) {
      throw new ConflictException('Idempotency-Key was already used for a different request');
    }
    return { kind: 'replayed', payment: existing };
  }

  private async dispatch(reserved: PaymentRecord): Promise<GatewayOutcome> {
    try {
      return await this.gateway.createPix({
        reference: reserved.id,
        amountCents: reserved.amountCents,
        currency: 'BRL',
      });
    } catch {
      return { kind: 'ambiguous', reason: 'gateway threw' };
    }
  }

  /** One conditional write from CREATING; never retried, never overwrites. */
  private async settle(id: string, outcome: GatewayOutcome): Promise<CreateResult> {
    if (outcome.kind !== 'created') {
      this.logger.warn(
        `Payment ${id}: provider outcome ${outcome.kind}` +
          (outcome.kind === 'ambiguous' || outcome.kind === 'rejected' ? ` (${outcome.reason})` : ''),
      );
    }
    switch (outcome.kind) {
      case 'created': {
        const { providerPaymentId, status, pixCode } = outcome;
        const payment = await this.finalWrite(id, () =>
          this.records.recordCreated(id, { providerPaymentId, status, pixCode }),
        );
        return { kind: 'created', payment };
      }
      case 'rejected':
        await this.finalWrite(id, () => this.records.recordFailure(id, 'INTEGRATION_ERROR'));
        throw new BadGatewayException('The payment provider rejected the request');
      case 'timeout':
        await this.finalWrite(id, () => this.records.recordFailure(id, 'UNKNOWN'));
        throw new GatewayTimeoutException('The payment provider did not answer in time');
      case 'ambiguous':
        await this.finalWrite(id, () => this.records.recordFailure(id, 'UNKNOWN'));
        throw new BadGatewayException('The payment provider outcome could not be confirmed');
    }
  }

  private async finalWrite(
    id: string,
    write: () => Promise<PaymentRecord | null>,
  ): Promise<PaymentRecord> {
    const payment = await this.acknowledged('final write', write).catch((error: unknown) => {
      this.logger.error(`Payment ${id}: final write not acknowledged; left for manual review`);
      throw error;
    });
    if (!payment) {
      this.logger.error(`Payment ${id}: no longer CREATING; final write skipped`);
      throw storageUnavailable();
    }
    return payment;
  }

  /** Any database error becomes a sanitized 503; the cause is logged, not returned. */
  private async acknowledged<T>(step: string, operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      const name = error instanceof Error ? error.name : 'unknown error';
      this.logger.warn(`Payment ${step} not acknowledged (${name})`);
      throw storageUnavailable(step);
    }
  }
}
