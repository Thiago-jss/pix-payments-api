import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaPaymentRepository } from '../src/payments/repositories/prisma-payment.repository.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { getPayment, listPayments, postPayment, startApp, type TestApp } from './support/app.js';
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

  describe('payment history', () => {
    type Status = 'PENDING' | 'UNKNOWN';
    interface Fixture {
      id: string;
      status: Status;
      createdAt: Date;
    }
    interface Item {
      id: string;
      status: string;
      createdAt: string;
    }

    // Far-future timestamps put this run's fixtures ahead of any other row in the table.
    let base: number;
    beforeEach(() => {
      base = Date.UTC(2199, 0, 1) + Math.floor(Math.random() * 1e10);
    });

    const insert = async (offsetMs: number, status: Status): Promise<Fixture> => {
      const row = { id: randomUUID(), status, createdAt: new Date(base + offsetMs) };
      await db.$executeRaw`
        INSERT INTO payments (id, product_id, amount_cents, status, idempotency_key, created_at)
        VALUES (${row.id}::uuid, 'digital-guide', 3990, ${status}::"PaymentStatus",
          ${ownKey(`history-${row.id}`)}, ${row.createdAt})`;
      return row;
    };

    /** createdAt DESC, then id DESC. */
    const newestFirst = (rows: Fixture[]) =>
      [...rows]
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1))
        .map((r) => r.id);

    const page = async (baseUrl: string, query: Record<string, string>) => {
      const response = await listPayments(baseUrl, `?${new URLSearchParams(query)}`);
      expect(response.status).toBe(200);
      return (await response.json()) as { items: Item[]; nextCursor: string | null };
    };

    /** Follows nextCursor until `since` is passed; older rows may belong to someone else. */
    const walk = async (baseUrl: string, query: Record<string, string>, since: Date, cursor?: string | null) => {
      const items: Item[] = [];
      for (;;) {
        const next = await page(baseUrl, { ...query, ...(cursor ? { cursor } : {}) });
        const recent = next.items.filter((i) => new Date(i.createdAt) >= since);
        items.push(...recent);
        cursor = next.nextCursor;
        if (!cursor || recent.length < next.items.length) return items;
      }
    };

    /** Seven rows; offsets 10 and 30 are shared by several rows, so ties cross page edges. */
    const seven = async () => {
      const rows: Fixture[] = [];
      for (const [offset, status] of [
        [30, 'PENDING'], [10, 'UNKNOWN'], [20, 'PENDING'], [10, 'PENDING'],
        [30, 'UNKNOWN'], [10, 'UNKNOWN'], [30, 'PENDING'],
      ] as const) {
        rows.push(await insert(offset, status));
      }
      return rows;
    };

    it.each(['1', '2', '3', '50'])(
      'lists newest first, ties by id, with no gap or duplicate at limit %s',
      async (limit) => {
        const rows = await seven();
        const items = await walk(await boot(), { limit }, new Date(base));
        expect(items.map((i) => i.id)).toEqual(newestFirst(rows));
        expect(gateway.calls).toHaveLength(0);
      },
    );

    it.each(['PENDING', 'UNKNOWN'] as const)('filters by %s across pages', async (status) => {
      const rows = await seven();
      const items = await walk(await boot(), { status, limit: '2' }, new Date(base));
      expect(items.map((i) => i.id)).toEqual(newestFirst(rows.filter((r) => r.status === status)));
      expect(new Set(items.map((i) => i.status))).toEqual(new Set([status]));
    });

    it('does not displace later results when a newer record arrives between pages', async () => {
      const rows = await seven();
      const url = await boot();
      const first = await page(url, { limit: '3' });
      const newer = await insert(60_000, 'PENDING');
      const rest = await walk(url, { limit: '3' }, new Date(base), first.nextCursor);
      expect([...first.items, ...rest].map((i) => i.id)).toEqual(newestFirst(rows));
      expect((await page(url, { limit: '1' })).items[0]!.id).toBe(newer.id);
    });

    it.each(['leaves the filter', 'is deleted'])('continues correctly when the anchor row %s', async (change) => {
      const rows = (await seven()).filter((r) => r.status === 'PENDING');
      const url = await boot();
      const first = await page(url, { status: 'PENDING', limit: '2' });
      const anchor = first.items[1]!.id;
      if (change === 'is deleted') await db.$executeRaw`DELETE FROM payments WHERE id = ${anchor}::uuid`;
      else await db.$executeRaw`UPDATE payments SET status = 'APPROVED' WHERE id = ${anchor}::uuid`;
      const rest = await walk(url, { status: 'PENDING', limit: '2' }, new Date(base), first.nextCursor);
      expect([...first.items, ...rest].map((i) => i.id)).toEqual(newestFirst(rows));
    });

    it('shows a created and replayed payment once, without another dispatch', async () => {
      const key = ownKey('history-replay');
      const url = await boot();
      const created = await (await postPayment(url, BODY, key)).json();
      expect((await postPayment(url, BODY, key)).status).toBe(200);
      const items = await walk(url, { status: 'PENDING' }, new Date(created.createdAt));
      const { pixCode, ...summary } = created;
      expect(pixCode).toMatch(/^SIMULATED_PIX_NOT_PAYABLE_/);
      expect(items.filter((i) => i.id === created.id)).toEqual([summary]);
      expect(await ownedRows()).toHaveLength(1);
      expect(gateway.calls).toHaveLength(1);
    });

    it('accepts the oldest and newest timestamps a cursor can carry', async () => {
      const url = await boot();
      for (const at of ['0001-01-01T00:00:00.000Z', '9999-12-31T23:59:59.999Z']) {
        await page(url, { limit: '1', cursor: Buffer.from(`${at}|${randomUUID()}|`).toString('base64url') });
      }
    });

    it('selects only the summary columns', async () => {
      await insert(0, 'PENDING');
      const [row] = await new PrismaPaymentRepository(db).list({ take: 1 });
      expect(Object.keys(row!).sort()).toEqual(
        ['amountCents', 'createdAt', 'currency', 'id', 'productId', 'status', 'updatedAt'],
      );
    });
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
