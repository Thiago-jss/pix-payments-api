import { randomBytes } from 'node:crypto';
import type { INestApplication, LoggerService } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { vi } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { configureApp } from '../../src/app.setup.js';
import { PAYMENT_GATEWAY, type PaymentGateway } from '../../src/payments/ports/payment-gateway.port.js';
import {
  PAYMENT_REPOSITORY,
  type PaymentRepository,
} from '../../src/payments/ports/payment-repository.port.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';

export interface TestApp {
  app: INestApplication;
  url: string;
}

/** Synthetic operator token for this test run: 32 random bytes as 64 lowercase hex. */
export const OPERATOR_TOKEN = randomBytes(32).toString('hex');

/**
 * Boots the real AppModule with the shared bootstrap; only the given seams are replaced.
 * The operator token reaches the app through its real configuration path (the environment),
 * so the payments guard always runs. Pass `operatorToken: null` to leave it unset.
 */
export async function startApp(seams: {
  gateway?: PaymentGateway;
  records?: PaymentRepository;
  prisma?: unknown;
  operatorToken?: string | null;
  logger?: LoggerService;
}): Promise<TestApp> {
  const token = seams.operatorToken === undefined ? OPERATOR_TOKEN : seams.operatorToken;
  vi.stubEnv('PAYMENTS_API_TOKEN', token ?? undefined);
  let builder = Test.createTestingModule({ imports: [AppModule] });
  if (seams.prisma) builder = builder.overrideProvider(PrismaService).useValue(seams.prisma);
  if (seams.records) builder = builder.overrideProvider(PAYMENT_REPOSITORY).useValue(seams.records);
  if (seams.gateway) builder = builder.overrideProvider(PAYMENT_GATEWAY).useValue(seams.gateway);
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication({ logger: seams.logger ?? false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  return { app, url: await app.getUrl() };
}

export const KEY = 'order-2026:checkout_1.a';

/** Authorization header for the operator token; `null` sends none. */
export function authHeaders(token: string | null = OPERATOR_TOKEN): Record<string, string> {
  return token === null ? {} : { authorization: `Bearer ${token}` };
}

export function postPayment(
  url: string,
  body: unknown,
  key: string | null = KEY,
  init: { rawBody?: string; contentType?: string; auth?: string | null } = {},
) {
  const headers: Record<string, string> = {
    'content-type': init.contentType ?? 'application/json',
    ...authHeaders(init.auth),
  };
  if (key !== null) headers['idempotency-key'] = key;
  return fetch(`${url}/api/v1/payments`, {
    method: 'POST',
    headers,
    body: init.rawBody ?? JSON.stringify(body),
  });
}

export function getPayment(url: string, id: string, auth: string | null = OPERATOR_TOKEN) {
  return fetch(`${url}/api/v1/payments/${id}`, { headers: authHeaders(auth) });
}

/** `query` is sent exactly as written, including its leading "?". */
export function listPayments(url: string, query = '', auth: string | null = OPERATOR_TOKEN) {
  return fetch(`${url}/api/v1/payments${query}`, { headers: authHeaders(auth) });
}

/** Captures every log line the app writes, for asserting what never reaches the logs. */
export class CapturingLogger implements LoggerService {
  readonly lines: string[] = [];
  private push(level: string, args: unknown[]) {
    this.lines.push(`${level} ${args.map((a) => (a instanceof Error ? `${a.name}: ${a.message} ${a.stack ?? ''} ${JSON.stringify(a)}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`);
  }
  log(...args: unknown[]) { this.push('log', args); }
  error(...args: unknown[]) { this.push('error', args); }
  warn(...args: unknown[]) { this.push('warn', args); }
  debug(...args: unknown[]) { this.push('debug', args); }
  verbose(...args: unknown[]) { this.push('verbose', args); }
  fatal(...args: unknown[]) { this.push('fatal', args); }
  get text() {
    return this.lines.join('\n');
  }
}
