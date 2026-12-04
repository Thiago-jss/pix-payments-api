import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  JuntosSeFazGateway,
  type HttpTransport,
} from '../src/payments/gateways/juntos-se-faz.gateway.js';
import { ControlledGateway } from './support/controlled-gateway.js';
import { InMemoryRecords } from './support/in-memory-records.js';
import {
  CapturingLogger,
  getPayment,
  KEY,
  OPERATOR_TOKEN,
  postPayment,
  startApp,
  type TestApp,
} from './support/app.js';

const BODY = { productId: 'digital-guide' };
const KNOWN_ID_MISSING = '9b2f4c1e-7a3d-4e8b-9c0a-1d2e3f4a5b6c';
/** Synthetic gateway credential, shaped like a valid operator token but distinct from it. */
const GATEWAY_TOKEN = randomBytes(32).toString('hex');
/** Harmless marker placed in submitted bodies; it must never come back or reach the logs. */
const MARKER = 'SYNTHETIC_MARKER_d41c7e';

let ctx: TestApp | undefined;
let gateway: ControlledGateway;
let records: InMemoryRecords;
let logs: CapturingLogger;

beforeEach(() => {
  gateway = new ControlledGateway();
  records = new InMemoryRecords();
  logs = new CapturingLogger();
  vi.stubEnv('JUNTOS_GATEWAY_TOKEN', GATEWAY_TOKEN);
});

afterEach(async () => {
  await ctx?.app.close();
  ctx = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function start(seams: Partial<Parameters<typeof startApp>[0]> = {}) {
  ctx = await startApp({
    gateway,
    records,
    prisma: { isReachable: async () => true },
    logger: logs,
    ...seams,
  });
  return ctx.url;
}

/** Sends raw header lines, so repeated headers reach the server as separate lines. */
function rawRequest(
  base: string,
  options: { method: string; path: string; headers: Record<string, string | string[]>; body?: string },
) {
  const url = new URL(base);
  return new Promise<{ status: number; headers: Record<string, unknown>; text: string }>(
    (resolve, reject) => {
      const req = httpRequest(
        { host: url.hostname, port: url.port, path: options.path, method: options.method, headers: options.headers },
        (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => (text += chunk));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
        },
      );
      req.on('error', reject);
      req.end(options.body);
    },
  );
}

function expectNoSecretsOrMarker(text: string) {
  expect(text).not.toContain(OPERATOR_TOKEN);
  expect(text).not.toContain(GATEWAY_TOKEN);
  expect(text).not.toContain(MARKER);
}

/** Every Authorization value that must be refused, each with a reason. */
const REFUSED: [string, string | null][] = [
  ['missing', null],
  ['empty', ''],
  ['the scheme alone', 'Bearer'],
  ['the scheme and a space', 'Bearer '],
  ['the token without a scheme', OPERATOR_TOKEN],
  ['another scheme', `Basic ${OPERATOR_TOKEN}`],
  ['a wrong token of the same shape', `Bearer ${'0'.repeat(64)}`],
  ['the token in uppercase', `Bearer ${OPERATOR_TOKEN.toUpperCase()}`],
  ['a truncated token', `Bearer ${OPERATOR_TOKEN.slice(0, 63)}`],
  ['an extended token', `Bearer ${OPERATOR_TOKEN}0`],
  ['a trailing extra field', `Bearer ${OPERATOR_TOKEN} extra`],
  ['a comma-joined pair', `Bearer ${OPERATOR_TOKEN}, Bearer ${OPERATOR_TOKEN}`],
  ['the gateway token', `Bearer ${GATEWAY_TOKEN}`],
];

describe('payments authorization: refusals', () => {
  async function expectUniform401(response: Response) {
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toMatch(/^Bearer( |$)/);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({
      statusCode: 401,
      message: 'Missing or invalid credentials',
      error: 'Unauthorized',
    });
    expectNoSecretsOrMarker(text);
  }

  it.each(REFUSED)('refuses POST with %s credentials on an existing key, touching nothing', async (_, value) => {
    records.seed({ idempotencyKey: KEY, status: 'PENDING' });
    const url = await start();
    const headers: Record<string, string> = { 'content-type': 'application/json', 'idempotency-key': KEY };
    if (value !== null) headers.authorization = value;
    const response = await fetch(`${url}/api/v1/payments`, {
      method: 'POST',
      headers,
      body: JSON.stringify(BODY),
    });
    await expectUniform401(response);
    expect(records.calls).toEqual([]);
    expect(records.reserveCalls).toBe(0);
    expect(gateway.calls).toHaveLength(0);
    // The capture is live (the fixed refusal line is there), and holds no secret.
    expect(logs.text).toContain('Payment request refused: missing or invalid credentials');
    expectNoSecretsOrMarker(logs.text);
  });

  it.each(REFUSED)('refuses GET with %s credentials on a known ID, touching nothing', async (_, value) => {
    const seeded = records.seed({ idempotencyKey: KEY, status: 'PENDING' });
    const url = await start();
    const headers: Record<string, string> = {};
    if (value !== null) headers.authorization = value;
    await expectUniform401(await fetch(`${url}/api/v1/payments/${seeded.id}`, { headers }));
    expect(records.calls).toEqual([]);
    expect(gateway.calls).toHaveLength(0);
    expectNoSecretsOrMarker(logs.text);
  });

  it('refuses before route validation: invalid UUID and missing Idempotency-Key still answer 401', async () => {
    const url = await start();
    await expectUniform401(await getPayment(url, 'not-a-uuid', null));
    await expectUniform401(await postPayment(url, BODY, null, { auth: null }));
    expect(records.calls).toEqual([]);
  });

  it.each([
    ['POST', '/api/v1/payments'],
    ['GET', `/api/v1/payments/${KNOWN_ID_MISSING}`],
  ])('refuses a repeated Authorization header on %s, even with the valid token twice', async (method, path) => {
    const url = await start();
    const response = await rawRequest(url, {
      method,
      path,
      headers: {
        authorization: [`Bearer ${OPERATOR_TOKEN}`, `Bearer ${OPERATOR_TOKEN}`],
        'content-type': 'application/json',
        'idempotency-key': KEY,
      },
      body: method === 'POST' ? JSON.stringify(BODY) : undefined,
    });
    expect(response.status).toBe(401);
    expect(String(response.headers['www-authenticate'])).toMatch(/^Bearer/);
    expect(records.calls).toEqual([]);
    expect(gateway.calls).toHaveLength(0);
  });
});

describe('payments authorization: valid credentials', () => {
  it.each(['Bearer', 'bearer', 'BEARER', 'bEaReR'])(
    'accepts the scheme spelled %s: create, replay and read',
    async (scheme) => {
      const url = await start();
      const auth = `${scheme} ${OPERATOR_TOKEN}`;
      const send = () =>
        fetch(`${url}/api/v1/payments`, {
          method: 'POST',
          headers: { authorization: auth, 'content-type': 'application/json', 'idempotency-key': KEY },
          body: JSON.stringify(BODY),
        });
      const created = await send();
      expect(created.status).toBe(201);
      const body = await created.json();
      expect((await send()).status).toBe(200);
      const read = await fetch(`${url}/api/v1/payments/${body.id}`, { headers: { authorization: auth } });
      expect(read.status).toBe(200);
      expect((await read.json()).id).toBe(body.id);
      expect(gateway.calls).toHaveLength(1);
      expectNoSecretsOrMarker(logs.text);
    },
  );
});

describe('payments authorization: operator configuration', () => {
  const misconfigured: [string, string | null][] = [
    ['missing', null],
    ['empty', ''],
    ['uppercase hex', OPERATOR_TOKEN.toUpperCase()],
    ['63 characters', OPERATOR_TOKEN.slice(0, 63)],
    ['65 characters', `${OPERATOR_TOKEN}0`],
    ['not hex', 'z'.repeat(64)],
    ['padded with spaces', ` ${OPERATOR_TOKEN} `],
  ];

  it.each(misconfigured)(
    'fails closed with a generic 503 when the operator token is %s; health and docs stay up',
    async (_, configured) => {
      const url = await start({ operatorToken: configured });
      for (const response of [
        await postPayment(url, BODY, KEY, { auth: configured || OPERATOR_TOKEN }),
        await getPayment(url, KNOWN_ID_MISSING, configured || OPERATOR_TOKEN),
        await postPayment(url, BODY, KEY, { auth: null }),
      ]) {
        expect(response.status).toBe(503);
        const text = await response.text();
        expect(JSON.parse(text)).toEqual({
          statusCode: 503,
          message: 'Payment operations are temporarily unavailable',
          error: 'Service Unavailable',
        });
        if (configured) expect(text).not.toContain(configured.trim());
      }
      expect((await fetch(`${url}/api/v1/health`)).status).toBe(200);
      expect((await fetch(`${url}/docs`)).status).toBe(200);
      expect((await fetch(`${url}/docs-json`)).status).toBe(200);
      expect(records.calls).toEqual([]);
      expect(gateway.calls).toHaveLength(0);
      expect(logs.text).toMatch(/Payment request refused: operator token (missing|malformed)\b/);
      if (configured) expect(logs.text).not.toContain(configured.trim());
    },
  );

  it('fails closed when the operator token reuses the gateway token, and never accepts it', async () => {
    const url = await start({ operatorToken: GATEWAY_TOKEN });
    const response = await postPayment(url, BODY, KEY, { auth: GATEWAY_TOKEN });
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain(GATEWAY_TOKEN);
    expect((await getPayment(url, KNOWN_ID_MISSING, GATEWAY_TOKEN)).status).toBe(503);
    expect((await fetch(`${url}/api/v1/health`)).status).toBe(200);
    expect(records.calls).toEqual([]);
    expect(gateway.calls).toHaveLength(0);
    expect(logs.text).not.toContain(GATEWAY_TOKEN);
  });
});

describe('payments authorization: gateway credential separation', () => {
  it('sends only the gateway token to the provider, never the operator token', async () => {
    const outbound: { url: string; authorization: string | null; body: string }[] = [];
    const transport: HttpTransport = async (target, init) => {
      const sent = JSON.parse(String(init.body));
      outbound.push({
        url: target,
        authorization: new Headers(init.headers).get('authorization'),
        body: String(init.body),
      });
      const id = `payments_${sent.reference.replaceAll('-', '').slice(0, 16)}`;
      return new Response(
        JSON.stringify({
          ...sent,
          id,
          status: 'pending',
          environment: 'staging',
          simulated: true,
          pix_code: `SIMULATED_PIX_NOT_PAYABLE_${id}`,
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    };
    const realAdapter = new JuntosSeFazGateway({ token: GATEWAY_TOKEN, transport });
    const url = await start({ gateway: realAdapter });

    const response = await postPayment(url, BODY);
    expect(response.status).toBe(201);
    expect(outbound).toHaveLength(1);
    expect(outbound[0]!.authorization).toBe(`Bearer ${GATEWAY_TOKEN}`);
    expect(JSON.stringify(outbound)).not.toContain(OPERATOR_TOKEN);

    // The gateway credential is no operator authority on either route.
    const id = (await response.json()).id;
    expect((await postPayment(url, BODY, KEY, { auth: GATEWAY_TOKEN })).status).toBe(401);
    expect((await getPayment(url, id, GATEWAY_TOKEN)).status).toBe(401);
    expect(outbound).toHaveLength(1);
  });

  it('with valid operator auth but no gateway token, only fresh creation is blocked', async () => {
    vi.stubEnv('JUNTOS_GATEWAY_TOKEN', '');
    const outbound = vi.spyOn(globalThis, 'fetch');
    const url = await start({ gateway: undefined });
    const seeded = records.seed({ idempotencyKey: 'old-key', status: 'PENDING' });

    const fresh = await postPayment(url, BODY);
    expect(fresh.status).toBe(503);
    expect((await fresh.json()).message).toBe('Payment creation is temporarily unavailable');
    expect((await postPayment(url, BODY, 'old-key')).status).toBe(200);
    expect((await getPayment(url, seeded.id)).status).toBe(200);
    expect(records.reserveCalls).toBe(0);
    for (const [target] of outbound.mock.calls) {
      expect(String(target)).toMatch(/^http:\/\/127\.0\.0\.1:/);
    }
  });
});

describe('public routes', () => {
  it('serves health, Swagger UI and the OpenAPI document without credentials', async () => {
    const url = await start();
    expect((await fetch(`${url}/api/v1/health`)).status).toBe(200);
    expect((await fetch(`${url}/docs`)).status).toBe(200);
    expect((await fetch(`${url}/docs-json`)).status).toBe(200);
  });
});

describe('HTTP parser boundary', () => {
  const GENERIC_400 = {
    statusCode: 400,
    message: 'Malformed JSON request body',
    error: 'Bad Request',
  };

  it.each([
    ['truncated JSON', `{"productId": "${MARKER}`],
    ['an unquoted token', `{"productId": ${MARKER}}`],
    ['a bare top-level string (strict mode)', `"${MARKER}"`],
    ['trailing garbage', `{"productId":"digital-guide"} ${MARKER}`],
  ])('answers %s with a stable generic 400 that never reflects the body', async (_, rawBody) => {
    const url = await start();
    for (const auth of [OPERATOR_TOKEN, null]) {
      // The parser runs before the route guard: malformed bodies get 400 with or without auth.
      const response = await postPayment(url, undefined, KEY, { rawBody, auth });
      expect(response.status).toBe(400);
      const text = await response.text();
      expect(JSON.parse(text)).toEqual(GENERIC_400);
      expect(text).not.toMatch(/Unexpected|JSON\.parse|position|token|SyntaxError/i);
      expectNoSecretsOrMarker(text);
    }
    expect(records.calls).toEqual([]);
    expect(gateway.calls).toHaveLength(0);
    expectNoSecretsOrMarker(logs.text);
  });

  it('keeps the existing 100kb body limit with a fixed 413 that never reflects the body', async () => {
    const url = await start();
    const oversized = JSON.stringify({ productId: 'digital-guide', pad: MARKER.repeat(5000) });
    expect(oversized.length).toBeGreaterThan(100 * 1024);
    for (const auth of [OPERATOR_TOKEN, null]) {
      const response = await postPayment(url, undefined, KEY, { rawBody: oversized, auth });
      expect(response.status).toBe(413);
      const text = await response.text();
      expect(JSON.parse(text)).toEqual({
        statusCode: 413,
        message: 'Request body is too large',
        error: 'Payload Too Large',
      });
      expectNoSecretsOrMarker(text);
    }
    // Just under the limit still reaches validation (and is refused there, not by the parser).
    const below = JSON.stringify({ productId: 'digital-guide', pad: 'x'.repeat(90 * 1024) });
    expect((await postPayment(url, undefined, KEY, { rawBody: below })).status).toBe(400);
    expect(records.calls).toEqual([]);
    expectNoSecretsOrMarker(logs.text);
  });

  it('does not reflect an unsupported charset name from the request', async () => {
    const url = await start();
    const response = await postPayment(url, BODY, KEY, {
      contentType: `application/json; charset=${MARKER}`,
    });
    expect(response.status).toBe(415);
    // body-parser uppercases the charset name it reports, so compare case-insensitively.
    expect((await response.text()).toLowerCase()).not.toContain(MARKER.toLowerCase());
    expect(logs.text.toLowerCase()).not.toContain(MARKER.toLowerCase());
  });

  it('keeps existing business validation messages', async () => {
    const url = await start();
    const response = await postPayment(url, { productId: 'digital-guide', extra: 1 });
    expect(response.status).toBe(400);
    expect((await response.json()).message).toBe('Body must contain only productId');
  });
});

describe('OpenAPI security', () => {
  it('documents the Bearer scheme and 401/503 on both payment operations, none on health', async () => {
    const url = await start();
    const spec = await (await fetch(`${url}/docs-json`)).json();
    const schemes = spec.components.securitySchemes;
    const [name] = Object.keys(schemes);
    expect(Object.keys(schemes)).toHaveLength(1);
    expect(schemes[name!]).toMatchObject({ type: 'http', scheme: 'bearer' });
    // An opaque token, not a JWT.
    expect(schemes[name!].bearerFormat).toBeUndefined();
    expect(JSON.stringify(schemes)).not.toMatch(/[0-9a-f]{64}/);
    expect(spec.security ?? []).toEqual([]);
    for (const op of [spec.paths['/api/v1/payments'].post, spec.paths['/api/v1/payments/{id}'].get]) {
      expect(op.security).toEqual([{ [name!]: [] }]);
      expect(op.responses['401']).toBeDefined();
      expect(op.responses['503']).toBeDefined();
      expect(op.responses['401'].headers?.['WWW-Authenticate']).toBeDefined();
    }
    expect(spec.paths['/api/v1/payments'].post.responses['413']).toBeDefined();
    expect(spec.paths['/api/v1/health'].get.security).toBeUndefined();
  });

  it('configures Swagger UI without persisted or prefilled authorization', async () => {
    const url = await start();
    const init = await (await fetch(`${url}/docs/swagger-ui-init.js`)).text();
    expect(init).toMatch(/"persistAuthorization":\s*false/);
    expect(init).not.toMatch(/preauthorize/i);
    expect(init).not.toContain(OPERATOR_TOKEN);
    expect(init).not.toMatch(/[0-9a-f]{64}/);
  });
});
