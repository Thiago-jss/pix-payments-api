import { createServer, type AddressInfo, type Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('PrismaService.isReachable', () => {
  it('resolves false in bounded time when the database never answers', async () => {
    const sockets: Socket[] = [];
    const silent = createServer((socket) => sockets.push(socket));
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const { port } = silent.address() as AddressInfo;
    vi.stubEnv('DATABASE_URL', `postgresql://u:p@127.0.0.1:${port}/db`);
    const prisma = new PrismaService();

    try {
      await expect(prisma.isReachable()).resolves.toBe(false);
    } finally {
      sockets.forEach((socket) => socket.destroy());
      silent.close();
      await prisma.onModuleDestroy();
    }
  }, 5000);
});
