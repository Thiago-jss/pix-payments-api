import type { PaymentStatus } from '../../generated/prisma/enums.js';
import type { CreatedStatus } from './payment-gateway.port.js';

export const PAYMENT_REPOSITORY = Symbol('PAYMENT_REPOSITORY');

/** What the API may read back: no idempotency key, no provider ID. */
export interface PaymentRecord {
  id: string;
  productId: string;
  amountCents: number;
  currency: string;
  status: PaymentStatus;
  pixCode: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** What a listing reads: no Pix code either. */
export type PaymentSummary = Omit<PaymentRecord, 'pixCode'>;

/** A place in the history order: createdAt descending, then id descending. */
export interface HistoryPosition {
  createdAt: Date;
  id: string;
}

export interface ListQuery {
  status?: PaymentStatus;
  /** Only payments strictly after this place; no payment needs to exist there. */
  after?: HistoryPosition;
  take: number;
}

export interface Reservation {
  idempotencyKey: string;
  productId: string;
  amountCents: number;
  currency: 'BRL';
}

export interface CreatedOutcome {
  providerPaymentId: string;
  status: CreatedStatus;
  pixCode: string;
}

/**
 * Persistence for the create/read use case. A thrown error means the write was
 * not acknowledged, not that it failed: it may still have committed.
 */
export interface PaymentRepository {
  findById(id: string): Promise<PaymentRecord | null>;
  findByIdempotencyKey(idempotencyKey: string): Promise<PaymentRecord | null>;
  /** At most `take` payments in history order, read live. */
  list(query: ListQuery): Promise<PaymentSummary[]>;
  /** Atomically claims the key. Null means the key is already taken. */
  reserve(reservation: Reservation): Promise<PaymentRecord | null>;
  /** Records a validated creation, only if the payment is still CREATING. */
  recordCreated(id: string, outcome: CreatedOutcome): Promise<PaymentRecord | null>;
  /** Records a rejection or an unproven outcome, only if the payment is still CREATING. */
  recordFailure(
    id: string,
    status: 'INTEGRATION_ERROR' | 'UNKNOWN',
  ): Promise<PaymentRecord | null>;
}
