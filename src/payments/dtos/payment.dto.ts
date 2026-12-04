import { BadRequestException } from '@nestjs/common';
import { ApiProperty, ApiSchema } from '@nestjs/swagger';
import type { PaymentRecord } from '../ports/payment-repository.port.js';

const PRODUCT_ID_PATTERN = '^[a-z0-9]+(?:-[a-z0-9]+)*$';
const PRODUCT_ID_MAX = 64;
export const IDEMPOTENCY_KEY_PATTERN = '^[A-Za-z0-9._:-]{1,128}$';

export const STATUSES = [
  'CREATING',
  'PENDING',
  'APPROVED',
  'DECLINED',
  'FAILED',
  'INTEGRATION_ERROR',
  'UNKNOWN',
] as const;

@ApiSchema({ name: 'CreatePaymentRequest', additionalProperties: false })
export class CreatePaymentDto {
  @ApiProperty({
    description: 'Catalog product. The price comes from the server catalog, never the client.',
    pattern: PRODUCT_ID_PATTERN,
    maxLength: PRODUCT_ID_MAX,
    example: 'digital-guide',
  })
  productId!: string;
}

@ApiSchema({ name: 'PaymentResponse' })
export class PaymentResponseDto {
  @ApiProperty({ format: 'uuid', description: 'Local payment ID' })
  id!: string;

  @ApiProperty({ example: 'digital-guide' })
  productId!: string;

  @ApiProperty({ type: 'integer', example: 3990, description: 'Amount in integer cents' })
  amountCents!: number;

  @ApiProperty({ enum: ['BRL'] })
  currency!: string;

  @ApiProperty({
    enum: STATUSES,
    description:
      'CREATING: reserved, provider outcome not recorded yet. UNKNOWN: provider outcome could ' +
      'not be proven. INTEGRATION_ERROR: provider rejected the request before creating it.',
  })
  status!: (typeof STATUSES)[number];

  @ApiProperty({ enum: [true], description: 'Always true: sandbox only, no real funds' })
  simulated!: true;

  @ApiProperty({
    type: 'string',
    nullable: true,
    description: 'Simulated, never payable. Null until a validated creation is recorded.',
    example: 'SIMULATED_PIX_NOT_PAYABLE_payments_0123456789abcdef',
  })
  pixCode!: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt!: string;

  @ApiProperty({ format: 'date-time' })
  updatedAt!: string;
}

@ApiSchema({ name: 'ErrorResponse' })
export class ErrorResponseDto {
  @ApiProperty({ type: 'integer' })
  statusCode!: number;

  @ApiProperty({ oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] })
  message!: string | string[];

  @ApiProperty()
  error!: string;
}

/** Explicit mapping: only these fields ever leave the API. */
export function toPaymentResponse(record: PaymentRecord): PaymentResponseDto {
  return {
    id: record.id,
    productId: record.productId,
    amountCents: record.amountCents,
    currency: record.currency,
    status: record.status,
    simulated: true,
    pixCode: record.pixCode,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

/** Strict: a plain object whose only property is a valid productId. */
export function parseCreatePaymentBody(body: unknown): CreatePaymentDto {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('Body must be a JSON object');
  }
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== 'productId') {
    throw new BadRequestException('Body must contain only productId');
  }
  const { productId } = body as { productId: unknown };
  if (
    typeof productId !== 'string' ||
    productId.length > PRODUCT_ID_MAX ||
    !new RegExp(PRODUCT_ID_PATTERN).test(productId)
  ) {
    throw new BadRequestException('productId must be a lowercase slug of up to 64 characters');
  }
  return { productId };
}

/** A repeated header arrives comma-joined, which the pattern rejects. */
export function parseIdempotencyKey(value: unknown): string {
  if (typeof value !== 'string' || !new RegExp(IDEMPOTENCY_KEY_PATTERN).test(value)) {
    throw new BadRequestException(
      'Idempotency-Key header is required: 1-128 ASCII letters, digits, ".", "_", ":" or "-"',
    );
  }
  return value;
}
