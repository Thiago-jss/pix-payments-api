import { Module } from '@nestjs/common';
import { HealthController } from './health/health.controller.js';
import { PaymentsModule } from './payments/payments.module.js';
import { PrismaModule } from './prisma/prisma.module.js';

@Module({
  imports: [PrismaModule, PaymentsModule],
  controllers: [HealthController],
})
export class AppModule {}
