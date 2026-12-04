import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { OPERATOR_SECURITY } from './payments/guards/payments-auth.guard.js';

export function setupOpenApi(app: INestApplication): void {
  const config = new DocumentBuilder()
    .setTitle('Pix Payments API')
    .setVersion('0.1.0')
    // Declared only; each protected operation opts in. Health and docs stay public.
    // addSecurity rather than addBearerAuth, which would label this opaque token a JWT.
    .addSecurity(OPERATOR_SECURITY, {
      type: 'http',
      scheme: 'bearer',
      description:
        'Operator token (PAYMENTS_API_TOKEN): 64 lowercase hex characters. ' +
        'Required on every payment operation. Not the payment provider token.',
    })
    .build();
  SwaggerModule.setup(
    'docs',
    app,
    () => SwaggerModule.createDocument(app, config),
    // The token is typed in by hand on each visit and never stored in the browser.
    { swaggerOptions: { persistAuthorization: false } },
  );
}
