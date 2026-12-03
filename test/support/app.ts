import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../../src/app.module.js';
import { configureApp } from '../../src/app.setup.js';
import { PAYMENT_GATEWAY, type PaymentGateway } from '../../src/payments/payment-gateway.port.js';
import { PaymentRecords } from '../../src/payments/payment-records.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';

export interface TestApp {
  app: INestApplication;
  url: string;
}

/** Boots the real AppModule with the shared bootstrap; only the given seams are replaced. */
export async function startApp(seams: {
  gateway?: PaymentGateway;
  records?: unknown;
  prisma?: unknown;
}): Promise<TestApp> {
  let builder = Test.createTestingModule({ imports: [AppModule] });
  if (seams.prisma) builder = builder.overrideProvider(PrismaService).useValue(seams.prisma);
  if (seams.records) builder = builder.overrideProvider(PaymentRecords).useValue(seams.records);
  if (seams.gateway) builder = builder.overrideProvider(PAYMENT_GATEWAY).useValue(seams.gateway);
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication({ logger: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  return { app, url: await app.getUrl() };
}

export const KEY = 'order-2026:checkout_1.a';

export function postPayment(
  url: string,
  body: unknown,
  key: string | null = KEY,
  init: { rawBody?: string; contentType?: string } = {},
) {
  const headers: Record<string, string> = {
    'content-type': init.contentType ?? 'application/json',
  };
  if (key !== null) headers['idempotency-key'] = key;
  return fetch(`${url}/api/v1/payments`, {
    method: 'POST',
    headers,
    body: init.rawBody ?? JSON.stringify(body),
  });
}
