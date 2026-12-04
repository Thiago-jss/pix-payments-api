import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';

// Needs a disposable PostgreSQL; skipped unless TEST_DATABASE_URL is set.
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('PrismaService query deadline (real PostgreSQL)', () => {
  let prisma: PrismaService;

  const backendPid = async () => {
    const rows = await prisma.$queryRaw<{ pid: number }[]>`
      SELECT pg_backend_pid() AS pid`;
    return rows[0]!.pid;
  };

  beforeAll(() => {
    vi.stubEnv('DATABASE_URL', url);
    prisma = new PrismaService();
  });

  afterAll(async () => {
    await prisma.onModuleDestroy();
    vi.unstubAllEnvs();
  });

  it('rejects an in-flight slow query, discards its connection and recovers', async () => {
    // Positive control: a normal query, which also establishes the connection.
    const before = await backendPid();
    expect(await backendPid()).toBe(before);

    // Queried directly, so the HTTP probe's Promise.race is not involved.
    const startedAt = Date.now();
    await expect(
      prisma.$queryRaw`SELECT pg_sleep(4)::text`,
    ).rejects.toThrow(/Query read timeout/);
    expect(Date.now() - startedAt).toBeLessThan(3500);

    // The stalled connection is not reused; no restart or reconnect needed.
    expect(await backendPid()).not.toBe(before);
    await expect(prisma.isReachable()).resolves.toBe(true);
  }, 15000);
});
