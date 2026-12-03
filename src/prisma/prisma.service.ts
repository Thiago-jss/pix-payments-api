import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';

const PROBE_TIMEOUT_MS = 2000;

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  constructor() {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error('DATABASE_URL is required');
    }
    super({
      adapter: new PrismaPg({
        connectionString,
        connectionTimeoutMillis: PROBE_TIMEOUT_MS,
        // Driver deadline for every query: pg rejects it and the pool discards
        // the stalled connection. The race in isReachable() cannot do that.
        query_timeout: PROBE_TIMEOUT_MS,
      }),
    });
  }

  /** Runs a trivial query, giving up after a fixed deadline. Never throws. */
  async isReachable(): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('Database probe timed out')),
        PROBE_TIMEOUT_MS,
      );
    });
    try {
      await Promise.race([this.$queryRaw`SELECT 1`, deadline]);
      return true;
    } catch {
      this.logger.warn('Database probe failed');
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
