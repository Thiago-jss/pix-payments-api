import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

let app: INestApplication | undefined;

async function start(isReachable: () => Promise<boolean>): Promise<string> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PrismaService)
    .useValue({ isReachable })
    .compile();
  app = moduleRef.createNestApplication({ logger: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  return app.getUrl();
}

afterEach(async () => {
  await app?.close();
});

describe('GET /api/v1/health', () => {
  it('returns 200 when the database is reachable', async () => {
    const url = await start(async () => true);
    const response = await fetch(`${url}/api/v1/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
  });

  it('returns 503 without leaking internals when it is not', async () => {
    const url = await start(async () => false);
    const response = await fetch(`${url}/api/v1/health`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: 'unavailable' });
  });

  it('documents both responses in OpenAPI and serves Swagger UI', async () => {
    const url = await start(async () => true);
    const spec = await (await fetch(`${url}/docs-json`)).json();
    expect(Object.keys(spec.paths)).toEqual(['/api/v1/health']);
    expect(Object.keys(spec.paths['/api/v1/health'].get.responses).sort()).toEqual([
      '200',
      '503',
    ]);
    expect(spec.servers ?? []).toEqual([]);
    const ui = await fetch(`${url}/docs`);
    expect(ui.status).toBe(200);
    expect(await ui.text()).toContain('swagger-ui');
  });

  it.each(['/health', '/api/health', '/api/v2/health'])(
    'has no alias at %s',
    async (path) => {
      const url = await start(async () => true);
      expect((await fetch(`${url}${path}`)).status).toBe(404);
    },
  );
});
