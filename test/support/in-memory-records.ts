import { randomUUID } from 'node:crypto';
import type {
  CreatedOutcome,
  ListQuery,
  PaymentRecord,
  PaymentRepository,
  Reservation,
} from '../../src/payments/ports/payment-repository.port.js';

type Row = PaymentRecord & { idempotencyKey: string; providerPaymentId: string | null };

/** Both parts have a fixed width, so string order is (createdAt, id) order. */
const position = (row: { createdAt: Date; id: string }) => row.createdAt.toISOString() + row.id;

const publicView = ({ idempotencyKey, providerPaymentId, ...record }: Row) => {
  void idempotencyKey;
  void providerPaymentId;
  return { ...record };
};

/** The PaymentRepository contract without a database; any step can be made to fail. */
export class InMemoryRecords implements PaymentRepository {
  readonly rows: Row[] = [];
  failOn = new Set<keyof InMemoryRecords>();
  reserveCalls = 0;
  /** Every store method entered, in order, whether or not it then fails. */
  readonly calls: string[] = [];

  private guard(step: keyof InMemoryRecords) {
    this.calls.push(String(step));
    if (this.failOn.has(step)) throw new Error(`simulated ${String(step)} failure`);
  }

  seed(row: Partial<Row> & Pick<Row, 'idempotencyKey' | 'status'>): PaymentRecord {
    const now = new Date('2026-01-01T12:00:00.000Z');
    const full: Row = {
      id: randomUUID(),
      productId: 'digital-guide',
      amountCents: 3990,
      currency: 'BRL',
      pixCode: null,
      providerPaymentId: null,
      createdAt: now,
      updatedAt: now,
      ...row,
    };
    this.rows.push(full);
    return publicView(full);
  }

  async findById(id: string) {
    this.guard('findById');
    const row = this.rows.find((r) => r.id === id);
    return row ? publicView(row) : null;
  }

  async findByIdempotencyKey(key: string) {
    this.guard('findByIdempotencyKey');
    const row = this.rows.find((r) => r.idempotencyKey === key);
    return row ? publicView(row) : null;
  }

  /** Returns full records on purpose: the HTTP layer must project them itself. */
  async list({ status, after, take }: ListQuery) {
    this.guard('list');
    return this.rows
      .filter((r) => !status || r.status === status)
      .filter((r) => !after || position(r) < position(after))
      .sort((a, b) => (position(a) < position(b) ? 1 : -1))
      .slice(0, take)
      .map(publicView);
  }

  async reserve(reservation: Reservation) {
    this.reserveCalls += 1;
    this.guard('reserve');
    if (this.rows.some((r) => r.idempotencyKey === reservation.idempotencyKey)) {
      return null;
    }
    return this.seed({ ...reservation, status: 'CREATING' });
  }

  private transition(id: string, change: Partial<Row>) {
    const row = this.rows.find((r) => r.id === id && r.status === 'CREATING');
    if (!row) return null;
    Object.assign(row, change, { updatedAt: new Date() });
    return publicView(row);
  }

  async recordCreated(id: string, outcome: CreatedOutcome) {
    this.guard('recordCreated');
    return this.transition(id, outcome);
  }

  async recordFailure(id: string, status: 'INTEGRATION_ERROR' | 'UNKNOWN') {
    this.guard('recordFailure');
    return this.transition(id, { status });
  }
}
