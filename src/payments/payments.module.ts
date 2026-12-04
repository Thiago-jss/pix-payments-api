import { Logger, Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { PaymentsController } from './controllers/payments.controller.js';
import { JuntosSeFazGateway } from './gateways/juntos-se-faz.gateway.js';
import { loadOperatorCredential, OPERATOR_CREDENTIAL } from './guards/operator-credential.js';
import { PaymentsAuthGuard } from './guards/payments-auth.guard.js';
import { PAYMENT_GATEWAY } from './ports/payment-gateway.port.js';
import { PAYMENT_REPOSITORY } from './ports/payment-repository.port.js';
import { PrismaPaymentRepository } from './repositories/prisma-payment.repository.js';
import { PaymentsService } from './services/payments.service.js';

@Module({
  imports: [PrismaModule],
  controllers: [PaymentsController],
  providers: [
    PaymentsService,
    PaymentsAuthGuard,
    { provide: PAYMENT_REPOSITORY, useClass: PrismaPaymentRepository },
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
