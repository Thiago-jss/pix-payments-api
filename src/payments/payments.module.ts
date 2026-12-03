import { Logger, Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { JuntosSeFazGateway } from './juntos-se-faz.gateway.js';
import { loadOperatorCredential, OPERATOR_CREDENTIAL } from './operator-credential.js';
import { PAYMENT_GATEWAY } from './payment-gateway.port.js';
import { PaymentRecords } from './payment-records.js';
import { PaymentsAuthGuard } from './payments-auth.guard.js';
import { PaymentsController } from './payments.controller.js';
import { PaymentsService } from './payments.service.js';

@Module({
  imports: [PrismaModule],
  controllers: [PaymentsController],
  providers: [
    PaymentsService,
    PaymentRecords,
    PaymentsAuthGuard,
    {
      provide: PAYMENT_GATEWAY,
      // A missing or malformed token does not block startup; new payments fail closed.
      // Only the gateway credential is passed: the operator token never reaches the provider.
      useFactory: () =>
        new JuntosSeFazGateway({ token: process.env.JUNTOS_GATEWAY_TOKEN }),
    },
    {
      provide: OPERATOR_CREDENTIAL,
      // Never blocks startup: health and docs stay up; payment operations answer 503.
      useFactory: () => {
        const credential = loadOperatorCredential(process.env);
        if (credential.kind !== 'ready') {
          new Logger('PaymentsModule').warn(
            `Operator token ${credential.reason}; payment operations will answer 503`,
          );
        }
        return credential;
      },
    },
  ],
})
export class PaymentsModule {}
