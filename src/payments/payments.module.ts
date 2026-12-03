import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { JuntosSeFazGateway } from './juntos-se-faz.gateway.js';
import { PAYMENT_GATEWAY } from './payment-gateway.port.js';
import { PaymentRecords } from './payment-records.js';
import { PaymentsController } from './payments.controller.js';
import { PaymentsService } from './payments.service.js';

@Module({
  imports: [PrismaModule],
  controllers: [PaymentsController],
  providers: [
    PaymentsService,
    PaymentRecords,
    {
      provide: PAYMENT_GATEWAY,
      // A missing or malformed token does not block startup; new payments fail closed.
      useFactory: () =>
        new JuntosSeFazGateway({ token: process.env.JUNTOS_GATEWAY_TOKEN }),
    },
  ],
})
export class PaymentsModule {}
