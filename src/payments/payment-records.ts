import { Injectable } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.js';
import type { PaymentStatus } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { CreatedStatus } from './payment-gateway.port.js';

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

const SELECT = {
  id: true,
  productId: true,
  amountCents: true,
  currency: true,
  status: true,
  pixCode: true,
  createdAt: true,
  updatedAt: true,
} as const;

const RETURNING = Prisma.sql`
  RETURNING id::text AS "id", product_id AS "productId", amount_cents AS "amountCents",
    currency, status::text AS "status", pix_code AS "pixCode",
    created_at AS "createdAt", updated_at AS "updatedAt"`;

/**
 * Persistence for the create/read use case. Every write is one autocommit
 * statement, so no transaction or lock outlives it. A thrown error means the
 * write was not acknowledged, not that it failed: a timed-out statement may
 * still have committed.
 */
@Injectable()
export class PaymentRecords {
  constructor(private readonly prisma: PrismaService) {}

  findById(id: string): Promise<PaymentRecord | null> {
    return this.prisma.payment.findUnique({ where: { id }, select: SELECT });
  }

  findByIdempotencyKey(idempotencyKey: string): Promise<PaymentRecord | null> {
    return this.prisma.payment.findUnique({ where: { idempotencyKey }, select: SELECT });
  }

  /**
   * Atomically claims the key. Null means the key is already taken; the
   * conflict target is the key alone, so any other unique violation throws.
   */
  async reserve(reservation: Reservation): Promise<PaymentRecord | null> {
    const rows = await this.prisma.$queryRaw<PaymentRecord[]>`
      INSERT INTO payments (product_id, amount_cents, currency, status, idempotency_key)
      VALUES (${reservation.productId}, ${reservation.amountCents}, ${reservation.currency},
        'CREATING', ${reservation.idempotencyKey})
      ON CONFLICT (idempotency_key) DO NOTHING
      ${RETURNING}`;
    return rows[0] ?? null;
  }

  /** Records a validated creation, only if the row is still CREATING. */
  async recordCreated(id: string, outcome: CreatedOutcome): Promise<PaymentRecord | null> {
    const rows = await this.prisma.$queryRaw<PaymentRecord[]>`
      UPDATE payments
      SET status = ${outcome.status}::"PaymentStatus",
        provider_payment_id = ${outcome.providerPaymentId},
        pix_code = ${outcome.pixCode},
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ${id}::uuid AND status = 'CREATING'
      ${RETURNING}`;
    return rows[0] ?? null;
  }

  /** Records a rejection or an unproven outcome, only if the row is still CREATING. */
  async recordFailure(
    id: string,
    status: 'INTEGRATION_ERROR' | 'UNKNOWN',
  ): Promise<PaymentRecord | null> {
    const rows = await this.prisma.$queryRaw<PaymentRecord[]>`
      UPDATE payments
      SET status = ${status}::"PaymentStatus", updated_at = CURRENT_TIMESTAMP
      WHERE id = ${id}::uuid AND status = 'CREATING'
      ${RETURNING}`;
    return rows[0] ?? null;
  }
}
