import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  JuntosSeFazGateway,
  type HttpTransport,
} from '../src/payments/gateways/juntos-se-faz.gateway.js';

const FIXED_TARGET = 'https://www.juntosefaz.com.br/gateway/api/v1/payments';
const TOKEN = 'synthetic-test-token_0000';
const REFERENCE = '0b9f7c4e-2a6d-4f3b-8e1c-5d7a9b0c1e2f';
const PROVIDER_ID = 'payments_0123456789abcdef';
const REQUEST = { reference: REFERENCE, amountCents: 3990, currency: 'BRL' as const };

interface Captured {
  method?: string;
  path?: string;
  headers: IncomingMessage['headers'];
  body: string;
}

type Handler = (res: ServerResponse) => void;

let server: Server;
let base: string;
let handler: Handler;
let captured: Captured[];
let transportTargets: string[];

/** Forwards the adapter's request to the local server and records the target it asked for. */
const transport: HttpTransport = (url, init) => {
  transportTargets.push(url);
  return fetch(`${base}/gateway/api/v1/payments`, init);
};

const gateway = (timeoutMs = 1000) =>
  new JuntosSeFazGateway({ token: TOKEN, transport, timeoutMs });

const validBody = (overrides: Record<string, unknown> = {}) => ({
  amount: 39.9,
  currency: 'BRL',
  reference: REFERENCE,
  method: 'pix',
  id: PROVIDER_ID,
  type: 'payments',
  status: 'pending',
  environment: 'staging',
  simulated: true,
  created_at: '2026-01-01T12:00:00.000Z',
  pix_code: `SIMULATED_PIX_NOT_PAYABLE_${PROVIDER_ID}`,
  ...overrides,
});

const reply = (status: number, body: unknown, headers: Record<string, string> = {}): Handler =>
  (res) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      captured.push({ method: req.method, path: req.url, headers: req.headers, body });
      handler(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  captured = [];
  transportTargets = [];
  handler = reply(201, validBody());
});

describe('JuntosSeFazGateway configuration', () => {
  it.each([
    ['missing', false, undefined],
    ['empty', false, ''],
    ['blank', false, '   '],
    ['containing a space', false, 'abc def'],
    ['containing a newline', false, 'abc\ndef'],
    ['oversized', false, 'a'.repeat(4097)],
    ['well formed', true, TOKEN],
  ])('treats a %s token as configured=%s', (_, expected, token) => {
    expect(new JuntosSeFazGateway({ token, transport }).isConfigured()).toBe(expected);
  });

  it('refuses to send anything without a valid token', async () => {
    const outcome = await new JuntosSeFazGateway({ token: '', transport }).createPix(REQUEST);
    expect(outcome.kind).toBe('ambiguous');
    expect(transportTargets).toHaveLength(0);
  });
});

describe('JuntosSeFazGateway request', () => {
  it('sends one POST to the fixed target with Bearer auth, JSON and amount in reais', async () => {
    const outcome = await gateway().createPix(REQUEST);
    expect(outcome.kind).toBe('created');
    expect(transportTargets).toEqual([FIXED_TARGET]);
    expect(captured).toHaveLength(1);
    const [sent] = captured;
    expect(sent!.method).toBe('POST');
    expect(sent!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(sent!.headers['content-type']).toBe('application/json');
    expect(JSON.parse(sent!.body)).toEqual({
      amount: 39.9,
      currency: 'BRL',
      method: 'pix',
      reference: REFERENCE,
    });
  });

  it('does not follow redirects', async () => {
    handler = reply(302, {}, { location: `/elsewhere` });
    const outcome = await gateway().createPix(REQUEST);
    expect(outcome.kind).toBe('ambiguous');
    expect(captured.map((c) => c.path)).toEqual(['/gateway/api/v1/payments']);
  });
});

describe('JuntosSeFazGateway outcomes', () => {
  it.each([
    ['pending', 'PENDING'],
    ['approved', 'APPROVED'],
    ['declined', 'DECLINED'],
    ['failed', 'FAILED'],
  ])('maps a validated %s creation to %s', async (status, mapped) => {
    handler = reply(201, validBody({ status }));
    expect(await gateway().createPix(REQUEST)).toEqual({
      kind: 'created',
      providerPaymentId: PROVIDER_ID,
      status: mapped,
      pixCode: `SIMULATED_PIX_NOT_PAYABLE_${PROVIDER_ID}`,
    });
  });

  it.each([
    ['401 invalid_token', 401, { error: 'invalid_token' }, 'invalid_token'],
    ['422 invalid_amount', 422, { error: 'invalid_amount' }, 'invalid_amount'],
  ])('reports a documented %s as a proven rejection', async (_, status, body, reason) => {
    handler = reply(status, body);
    expect(await gateway().createPix(REQUEST)).toEqual({ kind: 'rejected', reason });
  });

  const ambiguous: [string, Handler][] = [
    ['422 with another error code', reply(422, { error: 'request_error' })],
    ['401 with an undocumented body', reply(401, 'Unauthorized')],
    ['400', reply(400, { error: 'request_error' })],
    ['429', reply(429, { error: 'rate_limited' })],
    ['500', reply(500, { error: 'request_error' })],
    ['503', reply(503, { error: 'sandbox_unavailable' })],
    ['200 instead of 201', reply(200, validBody())],
    ['non-JSON 201', reply(201, '<html>ok</html>')],
    ['JSON array', reply(201, [validBody()])],
    ['production environment', reply(201, validBody({ environment: 'production' }))],
    ['simulated false', reply(201, validBody({ simulated: false }))],
    ['simulated as a string', reply(201, validBody({ simulated: 'true' }))],
    ['another reference', reply(201, validBody({ reference: 'someone-else' }))],
    ['another amount', reply(201, validBody({ amount: 3990 }))],
    ['amount as a string', reply(201, validBody({ amount: '39.9' }))],
    ['another currency', reply(201, validBody({ currency: 'USD' }))],
    ['another method', reply(201, validBody({ method: 'card' }))],
    ['missing id', reply(201, validBody({ id: undefined }))],
    ['empty id', reply(201, validBody({ id: '', pix_code: 'SIMULATED_PIX_NOT_PAYABLE_' }))],
    ['oversized id', reply(201, validBody({ id: 'p'.repeat(129), pix_code: `SIMULATED_PIX_NOT_PAYABLE_${'p'.repeat(129)}` }))],
    ['unknown status', reply(201, validBody({ status: 'captured' }))],
    ['missing pix_code', reply(201, validBody({ pix_code: undefined }))],
    ['a payable-looking pix_code', reply(201, validBody({ pix_code: '00020126580014br.gov.bcb.pix0136abc' }))],
    ['a pix_code bound to another id', reply(201, validBody({ pix_code: 'SIMULATED_PIX_NOT_PAYABLE_payments_ffffffffffffffff' }))],
    ['an oversized body', reply(201, validBody({ description: 'x'.repeat(64 * 1024) }))],
  ];

  it.each(ambiguous)('reports %s as ambiguous', async (_, scenario) => {
    handler = scenario;
    const outcome = await gateway().createPix(REQUEST);
    expect(outcome.kind).toBe('ambiguous');
    expect(captured).toHaveLength(1);
  });

  it.each([
    'constructor',
    'toString',
    'valueOf',
    'hasOwnProperty',
    '__proto__',
    'PENDING',
    'Pending',
    ' pending',
    'pending ',
  ])('reports the inherited or inexact status %j as ambiguous', async (status) => {
    handler = reply(201, validBody({ status }));
    const outcome = await gateway().createPix(REQUEST);
    expect(outcome).toEqual({ kind: 'ambiguous', reason: 'unknown status' });
    expect(captured).toHaveLength(1);
  });

  it('reports a transport failure as ambiguous', async () => {
    const failing = new JuntosSeFazGateway({
      token: TOKEN,
      transport: async () => {
        throw new TypeError('fetch failed');
      },
    });
    expect((await failing.createPix(REQUEST)).kind).toBe('ambiguous');
  });

  it('times out when no response arrives, within the deadline', async () => {
    handler = () => {}; // never answers
    const startedAt = Date.now();
    expect(await gateway(300).createPix(REQUEST)).toEqual({ kind: 'timeout' });
    expect(Date.now() - startedAt).toBeLessThan(1500);
  });

  it('times out when the body stalls after the headers', async () => {
    handler = (res) => {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.write('{"amount":39.9,');
    };
    const startedAt = Date.now();
    expect(await gateway(300).createPix(REQUEST)).toEqual({ kind: 'timeout' });
    expect(Date.now() - startedAt).toBeLessThan(1500);
  });

  it('uses a finite default timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      handler = () => {};
      const pending = new JuntosSeFazGateway({ token: TOKEN, transport }).createPix(REQUEST);
      await vi.waitFor(() => expect(captured).toHaveLength(1), { timeout: 2000, interval: 10 });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await pending).toEqual({ kind: 'timeout' });
    } finally {
      vi.useRealTimers();
    }
  });
});
