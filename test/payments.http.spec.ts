import { request as httpRequest } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ControlledGateway } from './support/controlled-gateway.js';
import { InMemoryRecords } from './support/in-memory-records.js';
import {
  authHeaders,
  getPayment,
  KEY,
  postPayment,
  startApp,
  type TestApp,
} from './support/app.js';

const ID_PATTERN = /^[0-9a-f-]{36}$/;
const BODY = { productId: 'digital-guide' };

let ctx: TestApp | undefined;
let gateway: ControlledGateway;
let records: InMemoryRecords;

beforeEach(() => {
  gateway = new ControlledGateway();
  records = new InMemoryRecords();
});

afterEach(async () => {
  await ctx?.app.close();
  ctx = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function start() {
  ctx = await startApp({ gateway, records, prisma: { isReachable: async () => true } });
  return ctx.url;
}

/** No response body may echo the key, provider internals or credentials. */
function expectSanitized(text: string) {
  expect(text).not.toMatch(/bearer|stack|prisma|payments_|idempotencyKey/i);
  expect(text).not.toContain(KEY);
}

describe('POST /api/v1/payments input validation', () => {
  const invalidBodies: [string, unknown][] = [
    ['an extra property', { productId: 'digital-guide', amount: 1 }],
    ['a missing productId', {}],
    ['a non-string productId', { productId: 42 }],
    ['an uppercase productId', { productId: 'Digital-Guide' }],
    ['a productId with spaces', { productId: 'digital guide' }],
    ['a productId over 64 chars', { productId: 'a'.repeat(65) }],
    ['an empty productId', { productId: '' }],
    ['an array body', [BODY]],
    ['a null body', null],
    ['a __proto__ key', JSON.parse('{"productId":"digital-guide","__proto__":{}}')],
  ];

  it.each(invalidBodies)('rejects %s with 400 and never reserves or dispatches', async (_, body) => {
    const url = await start();
    const response = await postPayment(url, body);
    expect(response.status).toBe(400);
    expectSanitized(await response.text());
    expect(records.reserveCalls).toBe(0);
    expect(gateway.calls).toHaveLength(0);
  });

  it('rejects malformed JSON and non-JSON bodies with 400', async () => {
    const url = await start();
    for (const init of [
      { rawBody: '{"productId":' },
      { rawBody: 'productId=digital-guide', contentType: 'application/x-www-form-urlencoded' },
      { rawBody: 'digital-guide', contentType: 'text/plain' },
      { rawBody: JSON.stringify(BODY), contentType: 'text/plain' },
    ]) {
      const response = await postPayment(url, undefined, KEY, init);
      expect(response.status).toBe(400);
    }
    expect(records.reserveCalls).toBe(0);
    expect(gateway.calls).toHaveLength(0);
  });

  it.each([
    ['missing', null],
    ['empty', ''],
    ['over 128 chars', 'k'.repeat(129)],
    ['with a space', 'order 1'],
    ['with a slash', 'order/1'],
    ['non-ASCII', 'pedido-ç'],
  ])('rejects an Idempotency-Key that is %s with 400', async (_, key) => {
    const url = await start();
    const response = await postPayment(url, BODY, key);
    expect(response.status).toBe(400);
    expect(records.reserveCalls).toBe(0);
    expect(gateway.calls).toHaveLength(0);
  });

  it('accepts a 128-char key made of every allowed character class', async () => {
    const url = await start();
    const key = 'aZ09._:-'.repeat(16);
    expect(key).toHaveLength(128);
    expect((await postPayment(url, BODY, key)).status).toBe(201);
  });

  it('rejects a repeated Idempotency-Key header with 400', async () => {
    const url = new URL(await start());
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          host: url.hostname,
          port: url.port,
          path: '/api/v1/payments',
          method: 'POST',
          headers: {
            ...authHeaders(),
            'content-type': 'application/json',
            'idempotency-key': ['a-1', 'a-2'],
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify(BODY));
    });
    expect(status).toBe(400);
    expect(gateway.calls).toHaveLength(0);
  });
});

describe('POST /api/v1/payments creation', () => {
  it('creates a simulated payment: 201, local Location and the mapped representation', async () => {
    const url = await start();
    const response = await postPayment(url, BODY);
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(Object.keys(body).sort()).toEqual(
      ['amountCents', 'createdAt', 'currency', 'id', 'pixCode', 'productId', 'simulated', 'status', 'updatedAt'],
    );
    expect(body).toMatchObject({
      productId: 'digital-guide',
      amountCents: 3990,
      currency: 'BRL',
      status: 'PENDING',
      simulated: true,
    });
    expect(body.id).toMatch(ID_PATTERN);
    expect(body.pixCode).toMatch(/^SIMULATED_PIX_NOT_PAYABLE_/);
    expect(new Date(body.createdAt).toISOString()).toBe(body.createdAt);
    expect(response.headers.get('location')).toBe(`/api/v1/payments/${body.id}`);
    expect(gateway.calls).toEqual([{ reference: body.id, amountCents: 3990, currency: 'BRL' }]);
  });

  it.each([
    ['without', '/api/v1/payments', 'location-plain-1'],
    ['with', '/api/v1/payments/', 'location-slash-1'],
  ])('returns a canonical Location for a POST %s a trailing slash, and GET resolves it', async (_, path, key) => {
    const url = await start();
    const response = await fetch(`${url}${path}`, {
      method: 'POST',
      headers: { ...authHeaders(), 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify(BODY),
    });
    expect(response.status).toBe(201);
    const created = await response.json();
    const location = response.headers.get('location');
    expect(location).toBe(`/api/v1/payments/${created.id}`);
    const read = await fetch(`${url}${location}`, { headers: authHeaders() });
    expect(read.status).toBe(200);
    expect((await read.json()).id).toBe(created.id);
  });

  it('returns 404 for an unknown product on a new key, before reserving', async () => {
    const url = await start();
    const response = await postPayment(url, { productId: 'missing-sku' });
    expect(response.status).toBe(404);
    expect(records.reserveCalls).toBe(0);
    expect(gateway.calls).toHaveLength(0);
  });

  it('fails closed with 503 when the gateway is not configured, before reserving', async () => {
    gateway.configured = false;
    const url = await start();
    const response = await postPayment(url, BODY);
    expect(response.status).toBe(503);
    expectSanitized(await response.text());
    expect(records.reserveCalls).toBe(0);
    expect(gateway.calls).toHaveLength(0);
  });
});

describe('POST /api/v1/payments replay and conflict', () => {
  it('replays the same intent with 200 and the current saved representation, without dispatching', async () => {
    const url = await start();
    const first = await (await postPayment(url, BODY)).json();
    const replay = await postPayment(url, BODY);
    expect(replay.status).toBe(200);
    expect(replay.headers.get('location')).toBeNull();
    expect(await replay.json()).toEqual(first);
    expect(gateway.calls).toHaveLength(1);
  });

  it.each(['CREATING', 'UNKNOWN', 'INTEGRATION_ERROR'] as const)(
    'replays a %s record with 200 and does not resend',
    async (status) => {
      gateway.configured = false; // replays must not depend on configuration
      const seeded = records.seed({ idempotencyKey: KEY, status });
      const url = await start();
      const replay = await postPayment(url, BODY);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({ id: seeded.id, status, pixCode: null });
      expect(gateway.calls).toHaveLength(0);
    },
  );

  it('returns 409 for a different intent with the same key, even if that product is unknown', async () => {
    records.seed({ idempotencyKey: KEY, status: 'PENDING' });
    const url = await start();
    const response = await postPayment(url, { productId: 'other-sku' });
    expect(response.status).toBe(409);
    expectSanitized(await response.text());
    expect(records.reserveCalls).toBe(0);
    expect(gateway.calls).toHaveLength(0);
  });

  it('replays when another request won the reservation race', async () => {
    const url = await start();
    // The pre-check sees nothing; the reservation then finds the key taken.
    const winner = records.seed({ idempotencyKey: 'other', status: 'CREATING' });
    const findByKey = records.findByIdempotencyKey.bind(records);
    let lookups = 0;
    records.findByIdempotencyKey = async (key) => {
      lookups += 1;
      if (lookups === 1) {
        records.rows.find((r) => r.id === winner.id)!.idempotencyKey = key;
        return null;
      }
      return findByKey(key);
    };
    const response = await postPayment(url, BODY);
    expect(response.status).toBe(200);
    expect((await response.json()).id).toBe(winner.id);
    expect(gateway.calls).toHaveLength(0);
  });
});

describe('POST /api/v1/payments ambiguity', () => {
  it.each([
    ['rejected', 502, 'INTEGRATION_ERROR', { kind: 'rejected', reason: 'invalid_amount' }],
    ['timed out', 504, 'UNKNOWN', { kind: 'timeout' }],
    ['ambiguous', 502, 'UNKNOWN', { kind: 'ambiguous', reason: 'malformed body' }],
  ] as const)(
    'records a %s outcome: answers %i, saves %s; a replay shows it without resending',
    async (_, httpStatus, recorded, outcome) => {
      gateway.respond = async () => outcome;
      const url = await start();
      const response = await postPayment(url, BODY);
      expect(response.status).toBe(httpStatus);
      expectSanitized(await response.text());
      expect(records.rows).toHaveLength(1);
      expect(records.rows[0]!.status).toBe(recorded);
      const replay = await postPayment(url, BODY);
      expect(replay.status).toBe(200);
      expect((await replay.json()).status).toBe(recorded);
      expect(gateway.calls).toHaveLength(1);
    },
  );

  it('answers 503 and never dispatches when the reservation is not acknowledged', async () => {
    records.failOn.add('reserve');
    const url = await start();
    const response = await postPayment(url, BODY);
    expect(response.status).toBe(503);
    expectSanitized(await response.text());
    expect(gateway.calls).toHaveLength(0);
  });

  it('answers 503 when the idempotency lookup fails', async () => {
    records.failOn.add('findByIdempotencyKey');
    const url = await start();
    expect((await postPayment(url, BODY)).status).toBe(503);
    expect(gateway.calls).toHaveLength(0);
  });

  it.each(['recordCreated', 'recordFailure'] as const)(
    'answers 503 when %s is not acknowledged, keeps CREATING and never resends',
    async (step) => {
      records.failOn.add(step);
      if (step === 'recordFailure') gateway.respond = async () => ({ kind: 'timeout' });
      const url = await start();
      const response = await postPayment(url, BODY);
      expect(response.status).toBe(503);
      expectSanitized(await response.text());
      expect(records.rows[0]!.status).toBe('CREATING');
      records.failOn.clear();
      const replay = await postPayment(url, BODY);
      expect(replay.status).toBe(200);
      expect((await replay.json()).status).toBe('CREATING');
      expect(gateway.calls).toHaveLength(1);
    },
  );
});

describe('GET /api/v1/payments/:id', () => {
  it('returns 200 with the saved representation and never calls the gateway', async () => {
    const seeded = records.seed({ idempotencyKey: KEY, status: 'UNKNOWN' });
    const url = await start();
    const response = await getPayment(url, seeded.id);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      id: seeded.id,
      productId: 'digital-guide',
      amountCents: 3990,
      currency: 'BRL',
      status: 'UNKNOWN',
      simulated: true,
      pixCode: null,
      createdAt: '2026-01-01T12:00:00.000Z',
      updatedAt: '2026-01-01T12:00:00.000Z',
    });
    expect(gateway.calls).toHaveLength(0);
  });

  it('returns 400 for an invalid UUID and 404 for a missing one', async () => {
    const url = await start();
    expect((await getPayment(url, 'not-a-uuid')).status).toBe(400);
    const missing = await getPayment(url, '9b2f4c1e-7a3d-4e8b-9c0a-1d2e3f4a5b6c');
    expect(missing.status).toBe(404);
  });

  it('returns a sanitized 503 when the database read fails', async () => {
    records.failOn.add('findById');
    const url = await start();
    const response = await getPayment(url, '9b2f4c1e-7a3d-4e8b-9c0a-1d2e3f4a5b6c');
    expect(response.status).toBe(503);
    expectSanitized(await response.text());
  });
});

describe('production composition without a token', () => {
  it('starts, serves health and docs, and answers 503 without any outbound request', async () => {
    vi.stubEnv('JUNTOS_GATEWAY_TOKEN', '');
    const outbound = vi.spyOn(globalThis, 'fetch');
    ctx = await startApp({ records, prisma: { isReachable: async () => true } });
    const { url } = ctx;
    const seeded = records.seed({ idempotencyKey: 'old-key', status: 'PENDING' });

    expect((await postPayment(url, BODY)).status).toBe(503);
    expect((await postPayment(url, BODY, 'old-key')).status).toBe(200);
    expect((await getPayment(url, seeded.id)).status).toBe(200);
    expect((await fetch(`${url}/api/v1/health`)).status).toBe(200);
    expect((await fetch(`${url}/docs`)).status).toBe(200);
    expect(records.reserveCalls).toBe(0);
    // Every fetch went to the local test server.
    for (const [target] of outbound.mock.calls) {
      expect(String(target)).toMatch(/^http:\/\/127\.0\.0\.1:/);
    }
  });
});

describe('OpenAPI', () => {
  it('documents both payment routes with their headers and actual status codes', async () => {
    const url = await start();
    const spec = await (await fetch(`${url}/docs-json`)).json();
    expect(Object.keys(spec.paths).sort()).toEqual([
      '/api/v1/health',
      '/api/v1/payments',
      '/api/v1/payments/{id}',
    ]);
    const post = spec.paths['/api/v1/payments'].post;
    expect(Object.keys(post.responses).sort()).toEqual(
      ['200', '201', '400', '401', '404', '409', '413', '415', '502', '503', '504'],
    );
    expect(post.parameters).toContainEqual(
      expect.objectContaining({ in: 'header', name: 'Idempotency-Key', required: true }),
    );
    expect(post.responses['201'].headers.Location).toBeDefined();
    expect(JSON.stringify(post.responses['200'])).toContain('UNKNOWN');
    const get = spec.paths['/api/v1/payments/{id}'].get;
    expect(Object.keys(get.responses).sort()).toEqual(['200', '400', '401', '404', '503']);
    const schema = spec.components.schemas.PaymentResponse;
    expect(Object.keys(schema.properties).sort()).toEqual(
      ['amountCents', 'createdAt', 'currency', 'id', 'pixCode', 'productId', 'simulated', 'status', 'updatedAt'],
    );
    expect(JSON.stringify(spec)).not.toMatch(/idempotencyKey|providerPaymentId/);
  });
});
