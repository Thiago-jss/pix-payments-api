import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ControlledGateway } from './support/controlled-gateway.js';
import { InMemoryRecords } from './support/in-memory-records.js';
import { KEY, listPayments, OPERATOR_TOKEN, startApp, type TestApp } from './support/app.js';

const ID = '6f1c2a9e-3b4d-4c5e-8f70-1a2b3c4d5e6f';
const AT = '2026-01-01T12:00:00.000Z';
const STATUSES = [
  'CREATING', 'PENDING', 'APPROVED', 'DECLINED', 'FAILED', 'INTEGRATION_ERROR', 'UNKNOWN',
] as const;

/** A cursor with arbitrary content; the control test proves this matches the real encoding. */
const forge = (content: string) => Buffer.from(content).toString('base64url');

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

async function start(seams: Partial<Parameters<typeof startApp>[0]> = {}) {
  ctx = await startApp({ gateway, records, prisma: { isReachable: async () => true }, ...seams });
  return ctx.url;
}

/** Seeds `count` payments one second apart and returns their IDs, newest first. */
function seedMany(count: number, status: (typeof STATUSES)[number] = 'PENDING') {
  return Array.from({ length: count }, (_, i) =>
    records.seed({
      idempotencyKey: `${status}-${i}`,
      status,
      createdAt: new Date(Date.parse(AT) + i * 1000),
    }).id,
  ).reverse();
}

describe('GET /api/v1/payments authorization', () => {
  it.each([
    ['missing', null],
    ['wrong', '0'.repeat(64)],
  ])('answers 401 to %s credentials before validating the query, and never lists', async (_, token) => {
    seedMany(1);
    const url = await start();
    for (const query of ['', '?limit=0', '?unknown=1', '?limit=1&limit=2']) {
      const response = await listPayments(url, query, token);
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer realm="payments"');
      expect(await response.json()).toEqual({
        statusCode: 401,
        message: 'Missing or invalid credentials',
        error: 'Unauthorized',
      });
    }
    expect(records.calls).toEqual([]);
  });

  it('answers the generic 503 when the operator token is not configured', async () => {
    const url = await start({ operatorToken: null });
    const response = await listPayments(url);
    expect(response.status).toBe(503);
    expect((await response.json()).message).toBe('Payment operations are temporarily unavailable');
    expect(records.calls).toEqual([]);
  });

  it('lists with operator credentials and no gateway credentials, without any outbound request', async () => {
    vi.stubEnv('JUNTOS_GATEWAY_TOKEN', '');
    const outbound = vi.spyOn(globalThis, 'fetch');
    const [id] = seedMany(1);
    const url = await start({ gateway: undefined });
    const response = await listPayments(url);
    expect(response.status).toBe(200);
    expect((await response.json()).items.map((i: { id: string }) => i.id)).toEqual([id]);
    for (const [target] of outbound.mock.calls) {
      expect(String(target)).toMatch(/^http:\/\/127\.0\.0\.1:/);
    }
  });
});

describe('GET /api/v1/payments query validation', () => {
  const invalid: [string, string][] = [
    ['an unknown parameter', '?page=1'],
    ['an unknown parameter next to a valid one', '?limit=5&page=1'],
    ['a bracketed name', '?limit[]=5'],
    ['a __proto__ name', '?__proto__=1'],
    ['a name in another case', '?Limit=5'],
    ['a repeated limit', '?limit=5&limit=5'],
    ['a repeated status', '?status=PENDING&status=PENDING'],
    ['a repeated cursor', `?cursor=${forge(`${AT}|${ID}|`)}&cursor=${forge(`${AT}|${ID}|`)}`],
    ['a repeat hidden by percent-encoding', '?limit=5&lim%69t=5'],
    ['a repeat after 1000 other parameters', `?limit=5&${'limit=5&'.repeat(1000)}`],
    ['an empty limit', '?limit='],
    ['a limit of zero', '?limit=0'],
    ['a limit over 50', '?limit=51'],
    ['a negative limit', '?limit=-1'],
    ['a fractional limit', '?limit=1.5'],
    ['a limit in exponent form', '?limit=1e1'],
    ['a hexadecimal limit', '?limit=0x10'],
    ['a limit with a leading zero', '?limit=05'],
    ['a limit with spaces', '?limit=%205'],
    ['a limit with a trailing newline', '?limit=5%0A'],
    ['an empty status', '?status='],
    ['an unknown status', '?status=PAID'],
    ['a lowercase status', '?status=pending'],
    ['a list of statuses', '?status=PENDING,UNKNOWN'],
    ['an inherited property name as status', '?status=constructor'],
    ['an empty cursor', '?cursor='],
    ['a cursor that is not base64url', '?cursor=***'],
    ['an oversized cursor', `?cursor=${'A'.repeat(5000)}`],
    ['a padded cursor', `?cursor=${forge(`${AT}|${ID}|`)}%3D`],
    ['a cursor with a missing part', `?cursor=${forge(`${AT}|${ID}`)}`],
    ['a cursor with an extra part', `?cursor=${forge(`${AT}|${ID}||`)}`],
    ['a cursor with a trailing newline', `?cursor=${forge(`${AT}|${ID}|\n`)}`],
    ['a cursor with a non-canonical timestamp', `?cursor=${forge(`2026-01-01T12:00:00Z|${ID}|`)}`],
    ['a cursor with an impossible date', `?cursor=${forge(`2026-02-30T12:00:00.000Z|${ID}|`)}`],
    ['a cursor with year zero', `?cursor=${forge(`0000-01-01T00:00:00.000Z|${ID}|`)}`],
    ['a cursor with an uppercase UUID', `?cursor=${forge(`${AT}|${ID.toUpperCase()}|`)}`],
    ['a cursor with an invalid UUID', `?cursor=${forge(`${AT}|not-a-uuid|`)}`],
    ['a cursor with an unknown status', `?cursor=${forge(`${AT}|${ID}|PAID`)}`],
    ['a filtered cursor without the filter', `?cursor=${forge(`${AT}|${ID}|PENDING`)}`],
    ['a filtered cursor with another filter', `?status=UNKNOWN&cursor=${forge(`${AT}|${ID}|PENDING`)}`],
    ['an unfiltered cursor with a filter', `?status=PENDING&cursor=${forge(`${AT}|${ID}|`)}`],
  ];

  it.each(invalid)('rejects %s with 400 and never reads', async (_, query) => {
    const url = await start();
    const response = await listPayments(url, query);
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body).toMatchObject({ statusCode: 400, error: 'Bad Request' });
    // Fixed messages: nothing submitted comes back.
    expect(body.message).not.toMatch(/PAID|constructor|__proto__|AAAA/);
    expect(records.calls).toEqual([]);
  });

  it('accepts well-formed cursors, every status and both limit bounds', async () => {
    const url = await start();
    for (const query of [
      '?',
      '?limit=1',
      '?limit=50',
      `?cursor=${forge(`${AT}|${ID}|`)}`,
      ...STATUSES.map((s) => `?status=${s}`),
      ...STATUSES.map((s) => `?status=${s}&cursor=${forge(`${AT}|${ID}|${s}`)}`),
    ]) {
      expect((await listPayments(url, query)).status, query).toBe(200);
    }
  });
});

describe('GET /api/v1/payments results', () => {
  it('answers 200 with an empty page when nothing matches', async () => {
    seedMany(1, 'PENDING');
    const url = await start();
    const response = await listPayments(url, '?status=FAILED');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ items: [], nextCursor: null });
  });

  it('exposes exactly the summary fields, even when storage returns more', async () => {
    const providerPaymentId = `payments_${randomBytes(8).toString('hex')}`;
    const { id } = records.seed({
      idempotencyKey: KEY,
      status: 'PENDING',
      providerPaymentId,
      pixCode: `SIMULATED_PIX_NOT_PAYABLE_${providerPaymentId}`,
    });
    const url = await start();
    const text = await (await listPayments(url)).text();
    expect(JSON.parse(text)).toEqual({
      items: [
        {
          id,
          productId: 'digital-guide',
          amountCents: 3990,
          currency: 'BRL',
          status: 'PENDING',
          simulated: true,
          createdAt: AT,
          updatedAt: AT,
        },
      ],
      nextCursor: null,
    });
    for (const secret of [providerPaymentId, KEY, OPERATOR_TOKEN]) expect(text).not.toContain(secret);
  });

  it('defaults to 20 items and follows nextCursor to a final null', async () => {
    const ids = seedMany(45);
    const url = await start();
    const seen: string[] = [];
    const sizes: number[] = [];
    let query = '';
    for (;;) {
      const { items, nextCursor } = await (await listPayments(url, query)).json();
      sizes.push(items.length);
      seen.push(...items.map((i: { id: string }) => i.id));
      if (nextCursor === null) break;
      expect(nextCursor).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
      query = `?cursor=${nextCursor}`;
    }
    expect(sizes).toEqual([20, 20, 5]);
    expect(seen).toEqual(ids);
    expect(gateway.calls).toHaveLength(0);
  });

  it('returns null, not an empty extra page, when the last page is exactly full', async () => {
    seedMany(3);
    const url = await start();
    expect(await (await listPayments(url, '?limit=3')).json()).toMatchObject({ nextCursor: null });
  });

  it('binds nextCursor to the active filter', async () => {
    seedMany(3, 'UNKNOWN');
    const url = await start();
    const { nextCursor } = await (await listPayments(url, '?status=UNKNOWN&limit=2')).json();
    expect((await listPayments(url, `?cursor=${nextCursor}`)).status).toBe(400);
    const next = await listPayments(url, `?status=UNKNOWN&limit=2&cursor=${nextCursor}`);
    expect((await next.json()).items).toHaveLength(1);
  });

  it('only reads: no write step and no dispatch', async () => {
    seedMany(2, 'CREATING');
    const url = await start();
    await listPayments(url, '?status=CREATING');
    expect(records.calls).toEqual(['list']);
    expect(gateway.calls).toHaveLength(0);
  });

  it('answers a sanitized 503 when the database read fails', async () => {
    records.failOn.add('list');
    const url = await start();
    const response = await listPayments(url);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      statusCode: 503,
      message: 'Payment storage is temporarily unavailable',
      error: 'Service Unavailable',
    });
  });

  it('keeps GET by ID on its own route', async () => {
    const url = await start();
    expect((await listPayments(url, `/${randomUUID()}`)).status).toBe(404);
    expect(records.calls).toEqual(['findById']);
  });
});

describe('GET /api/v1/payments OpenAPI', () => {
  it('documents the query, security, responses and examples', async () => {
    const url = await start();
    const spec = await (await fetch(`${url}/docs-json`)).json();
    const op = spec.paths['/api/v1/payments'].get;
    expect(op.security).toEqual([{ 'operator-token': [] }]);
    expect(Object.keys(op.responses).sort()).toEqual(['200', '400', '401', '503']);
    expect(op.responses['401'].headers['WWW-Authenticate']).toBeDefined();

    const params = Object.fromEntries(op.parameters.map((p: { name: string }) => [p.name, p]));
    expect(Object.keys(params).sort()).toEqual(['cursor', 'limit', 'status']);
    for (const p of op.parameters) expect(p).toMatchObject({ in: 'query', required: false });
    expect(params.status.schema).toEqual({ type: 'string', enum: [...STATUSES] });
    expect(params.limit.schema).toEqual({ type: 'integer', minimum: 1, maximum: 50, default: 20 });
    expect(params.cursor.schema).toMatchObject({ type: 'string', maxLength: 128 });

    const json = op.responses['200'].content['application/json'];
    const page = spec.components.schemas[json.schema.$ref.split('/').pop()];
    expect(page.required.sort()).toEqual(['items', 'nextCursor']);
    const summary = spec.components.schemas[page.properties.items.items.$ref.split('/').pop()];
    const fields = ['amountCents', 'createdAt', 'currency', 'id', 'productId', 'simulated', 'status', 'updatedAt'];
    expect(Object.keys(summary.properties).sort()).toEqual(fields);

    // Examples match the documented shape, and their cursor is one the API accepts.
    const examples = Object.values<{ value: { items: object[]; nextCursor: string | null } }>(json.examples);
    expect(examples.length).toBeGreaterThan(1);
    for (const { value } of examples) {
      for (const item of value.items) expect(Object.keys(item).sort()).toEqual(fields);
      if (value.nextCursor) {
        expect((await listPayments(url, `?cursor=${value.nextCursor}`)).status).toBe(200);
      }
    }
  });
});
