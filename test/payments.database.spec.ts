import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaPaymentRepository } from '../src/payments/repositories/prisma-payment.repository.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { getPayment, postPayment, startApp, type TestApp } from './support/app.js';
import {
  ControlledGateway,
  createdOutcome,
  deferred,
} from './support/controlled-gateway.js';

// Needs a disposable PostgreSQL with migrations applied; skipped unless TEST_DATABASE_URL is set.
// The URL does not prove the database is ours, so this suite only reads, asserts on and
// deletes rows under idempotency keys it generated in this run; other rows are never touched.
const url = process.env.TEST_DATABASE_URL;
const BODY = { productId: 'digital-guide' };
const RUN = `dbspec-${randomUUID()}`;

describe.skipIf(!url)('payments against real PostgreSQL', () => {
  let db: PrismaService;
  let gateway: ControlledGateway;
  const apps: TestApp[] = [];
  let ownedKeys: string[] = [];

  /** A key unique to this run and test; its row is removed after the test. */
  const ownKey = (label: string) => {
    const key = `${RUN}:${label}`;
    ownedKeys.push(key);
    return key;
  };

  const boot = async () => {
    const started = await startApp({ gateway });
    apps.push(started);
    return started.url;
  };

  /** Rows under this test's own keys only. */
  const ownedRows = () =>
    db.$queryRaw<{ id: string; status: string; provider_payment_id: string | null }[]>`
      SELECT id::text, status::text, provider_payment_id FROM payments
      WHERE idempotency_key = ANY(${ownedKeys}::text[]) ORDER BY created_at`;

  beforeAll(() => {
    vi.stubEnv('DATABASE_URL', url);
    db = new PrismaService();
  });

  afterAll(async () => {
    await db.onModuleDestroy();
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    gateway = new ControlledGateway();
    ownedKeys = [];
  });

  afterEach(async () => {
    while (apps.length) await apps.pop()!.app.close();
    await db.$executeRaw`DELETE FROM payments WHERE idempotency_key = ANY(${ownedKeys}::text[])`;
  });

  it('lets only the reserving request dispatch while a concurrent one replays the same ID', async () => {
    const entered = deferred();
    const release = deferred();
    gateway.respond = async (request) => {
      entered.resolve();
      await release.promise; // held after the reservation committed
      return createdOutcome(request);
    };
    const key = ownKey('barrier');
    const base = await boot();

    const first = postPayment(base, BODY, key);
    await entered.promise;
    const second = await postPayment(base, BODY, key);
    expect(second.status).toBe(200);
    const replayed = await second.json();
    expect(replayed.status).toBe('CREATING');

    release.resolve();
    const created = await first;
    expect(created.status).toBe(201);
    const body = await created.json();
    expect(body.id).toBe(replayed.id);
    expect(body.status).toBe('PENDING');

    expect(await ownedRows()).toEqual([
      { id: body.id, status: 'PENDING', provider_payment_id: expect.stringMatching(/^payments_/) },
    ]);
    expect(gateway.calls.map((c) => c.reference)).toEqual([body.id]);
  });

  it('resolves a burst of simultaneous requests for one key to one row and one dispatch', async () => {
    gateway.respond = async (request) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return createdOutcome(request);
    };
    const key = ownKey('burst');
    const base = await boot();
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => postPayment(base, BODY, key)),
    );
    const statuses = responses.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 200, 200, 200, 200, 200, 200, 200, 200, 201]);
    const ids = new Set(await Promise.all(responses.map(async (r) => (await r.json()).id)));
    expect(ids.size).toBe(1);
    expect((await ownedRows()).map((r) => r.id)).toEqual([...ids]);
    expect(gateway.calls.map((c) => c.reference)).toEqual([...ids]);
  });

  it('reads the saved row from PostgreSQL after the app is recreated, and replays without dispatching', async () => {
    const key = ownKey('recreate');
    const created = await (await postPayment(await boot(), BODY, key)).json();
    await apps.pop()!.app.close();

    gateway = new ControlledGateway();
    const base = await boot();
    const read = await getPayment(base, created.id);
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual(created);

    const replay = await postPayment(base, BODY, key);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(created);
    expect(gateway.calls).toHaveLength(0);
  });

  it('records UNKNOWN after a gateway timeout and never resends on replay', async () => {
    gateway.respond = async () => ({ kind: 'timeout' });
    const key = ownKey('timeout');
    const base = await boot();
    expect((await postPayment(base, BODY, key)).status).toBe(504);
    const replay = await postPayment(base, BODY, key);
    expect(replay.status).toBe(200);
    expect((await replay.json()).status).toBe('UNKNOWN');
    expect((await ownedRows()).map((r) => r.status)).toEqual(['UNKNOWN']);
    expect(gateway.calls).toHaveLength(1);
  });

  it('answers 503 when the final write times out, and the replay never resends even if it committed', async () => {
    const locker = new PrismaService();
    const lockHeld = deferred();
    const unlock = deferred();
    let lockTx: Promise<unknown> | undefined;
    gateway.respond = async (request) => {
      // Another session locks the reserved row, so the final UPDATE outlives the driver deadline.
      lockTx = locker.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM payments WHERE id = ${request.reference}::uuid FOR UPDATE`;
          lockHeld.resolve();
          await unlock.promise;
        },
        { timeout: 15000 },
      );
      await lockHeld.promise;
      return createdOutcome(request);
    };
    const key = ownKey('final-write');
    try {
      const base = await boot();
      const response = await postPayment(base, BODY, key);
      expect(response.status).toBe(503);
      expect(await response.text()).not.toMatch(/prisma|timeout|payments_/i);

      unlock.resolve();
      await lockTx;
      // The abandoned UPDATE may still run server-side: either state is legitimate.
      await new Promise((resolve) => setTimeout(resolve, 500));
      const replay = await postPayment(base, BODY, key);
      expect(replay.status).toBe(200);
      const replayed = await replay.json();
      expect(['CREATING', 'PENDING']).toContain(replayed.status);
      console.info(`[evidence] status after ambiguous final write: ${replayed.status}`);
      expect((await ownedRows()).map((r) => r.id)).toEqual([replayed.id]);
      expect(gateway.calls).toHaveLength(1);
    } finally {
      unlock.resolve();
      await locker.onModuleDestroy();
    }
  }, 20000);

  it('does not treat a non-key unique violation as an idempotent replay', async () => {
    // A foreign row (still test-owned) already holds the provider ID the gateway will return.
    const key = ownKey('provider-clash');
    const foreignKey = ownKey('provider-clash-foreign');
    gateway.respond = async (request) => {
      const outcome = createdOutcome(request);
      if (outcome.kind === 'created') {
        await db.$executeRaw`
          INSERT INTO payments (product_id, amount_cents, status, idempotency_key, provider_payment_id)
          VALUES ('digital-guide', 3990, 'PENDING', ${foreignKey}, ${outcome.providerPaymentId})`;
      }
      return outcome;
    };
    const base = await boot();
    const response = await postPayment(base, BODY, key);
    expect(response.status).toBe(503);
    const replay = await postPayment(base, BODY, key);
    expect(replay.status).toBe(200);
    expect((await replay.json()).status).toBe('CREATING');
    expect(gateway.calls).toHaveLength(1);
  });

  describe('PrismaPaymentRepository', () => {
    const reservation = (idempotencyKey: string) => ({
      idempotencyKey,
      productId: 'digital-guide',
      amountCents: 3990,
      currency: 'BRL' as const,
    });

    it('reserves a key once, scoped to that key', async () => {
      const records = new PrismaPaymentRepository(db);
      const key = ownKey('reserve');
      const reserved = await records.reserve(reservation(key));
      expect(reserved).toMatchObject({ status: 'CREATING', pixCode: null, amountCents: 3990 });
      expect(await records.reserve(reservation(key))).toBeNull();
      expect(await records.reserve(reservation(ownKey('reserve-other')))).not.toBeNull();
      expect(await records.findByIdempotencyKey(key)).toEqual(reserved);
      expect(await records.findById(reserved!.id)).toEqual(reserved);
    });

    it('transitions only from CREATING and never overwrites a recorded outcome', async () => {
      const records = new PrismaPaymentRepository(db);
      const { id } = (await records.reserve(reservation(ownKey('transition'))))!;
      const providerPaymentId = `payments_${randomBytes(8).toString('hex')}`;
      const created = await records.recordCreated(id, {
        providerPaymentId,
        status: 'APPROVED',
        pixCode: `SIMULATED_PIX_NOT_PAYABLE_${providerPaymentId}`,
      });
      expect(created).toMatchObject({ id, status: 'APPROVED' });
      expect(created!.updatedAt.getTime()).toBeGreaterThanOrEqual(created!.createdAt.getTime());
      expect(await records.recordFailure(id, 'UNKNOWN')).toBeNull();
      expect(await records.findById(id)).toEqual(created);
    });
  });
});
