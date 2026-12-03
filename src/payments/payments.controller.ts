import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import {
  ApiBadGatewayResponse,
  ApiBadRequestResponse,
  ApiBody,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiGatewayTimeoutResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import {
  CreatePaymentDto,
  ErrorResponseDto,
  IDEMPOTENCY_KEY_PATTERN,
  parseCreatePaymentBody,
  parseIdempotencyKey,
  PaymentResponseDto,
  toPaymentResponse,
} from './payment.dto.js';
import { PaymentsService } from './payments.service.js';

// Fictitious examples only.
const EXAMPLE_ID = '6f1c2a9e-3b4d-4c5e-8f70-1a2b3c4d5e6f';
const example = (status: string, pixCode: string | null) => ({
  id: EXAMPLE_ID,
  productId: 'digital-guide',
  amountCents: 3990,
  currency: 'BRL',
  status,
  simulated: true,
  pixCode,
  createdAt: '2026-01-01T12:00:00.000Z',
  updatedAt: '2026-01-01T12:00:01.000Z',
});
const EXAMPLE_PIX = 'SIMULATED_PIX_NOT_PAYABLE_payments_0123456789abcdef';
const error = (statusCode: number, err: string, message: string) => ({
  type: ErrorResponseDto,
  example: { statusCode, message, error: err },
});

@ApiTags('payments')
@Controller('payments')
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Post()
  @ApiOperation({
    summary: 'Create a simulated Pix payment',
    description:
      'Sandbox only: 201 means a simulated resource was created, not paid. ' +
      'Repeating the same intent with the same Idempotency-Key never contacts the provider again.',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: 'Client-chosen key for this intent. Reuse it to retry safely.',
    schema: { type: 'string', pattern: IDEMPOTENCY_KEY_PATTERN, minLength: 1, maxLength: 128 },
    example: 'checkout-2026-0001',
  })
  @ApiBody({ type: CreatePaymentDto })
  @ApiCreatedResponse({
    description: 'Simulated payment created and recorded (not paid)',
    type: PaymentResponseDto,
    headers: {
      Location: {
        description: 'Local URL of the recorded payment',
        schema: { type: 'string', example: `/api/v1/payments/${EXAMPLE_ID}` },
      },
    },
    example: example('PENDING', EXAMPLE_PIX),
  })
  @ApiOkResponse({
    description:
      'Replay of the same intent: the current recorded state, whatever it is. Nothing is sent.',
    type: PaymentResponseDto,
    examples: {
      pending: { summary: 'Recorded creation', value: example('PENDING', EXAMPLE_PIX) },
      unknown: { summary: 'Provider outcome could not be proven', value: example('UNKNOWN', null) },
      creating: { summary: 'First request still in flight', value: example('CREATING', null) },
    },
  })
  @ApiBadRequestResponse({
    description:
      'Non-JSON or malformed body, extra properties, or missing/invalid Idempotency-Key',
    ...error(400, 'Bad Request', 'Body must contain only productId'),
  })
  @ApiNotFoundResponse({
    description: 'Unknown product on a new key',
    ...error(404, 'Not Found', 'Product not found'),
  })
  @ApiConflictResponse({
    description: 'Idempotency-Key already used for a different intent',
    ...error(409, 'Conflict', 'Idempotency-Key was already used for a different request'),
  })
  @ApiBadGatewayResponse({
    description:
      'Provider rejected the request (recorded INTEGRATION_ERROR) or its outcome could not be ' +
      'proven (recorded UNKNOWN). Replay with the same key to read the record.',
    ...error(502, 'Bad Gateway', 'The payment provider outcome could not be confirmed'),
  })
  @ApiServiceUnavailableResponse({
    description:
      'Payment creation not configured, or storage did not acknowledge a write. ' +
      'Nothing is resent automatically.',
    ...error(503, 'Service Unavailable', 'Payment creation is temporarily unavailable'),
  })
  @ApiGatewayTimeoutResponse({
    description: 'Provider did not answer in time (recorded UNKNOWN)',
    ...error(504, 'Gateway Timeout', 'The payment provider did not answer in time'),
  })
  async create(
    @Headers('idempotency-key') idempotencyKey: unknown,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<PaymentResponseDto> {
    const key = parseIdempotencyKey(idempotencyKey);
    // Form or text bodies would otherwise be parsed into the same shape.
    if (!request.is('application/json')) {
      throw new BadRequestException('Content-Type must be application/json');
    }
    const { productId } = parseCreatePaymentBody(body);
    const result = await this.payments.create(productId, key);
    if (result.kind === 'created') {
      response.status(HttpStatus.CREATED);
      // Built from the matched request path, so the prefix and version are not repeated
      // here; trailing slashes (which the route accepts) are dropped to avoid "//".
      const collection = `${request.baseUrl}${request.path}`.replace(/\/+$/, '');
      response.location(`${collection}/${result.payment.id}`);
    } else {
      response.status(HttpStatus.OK);
    }
    return toPaymentResponse(result.payment);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Read a recorded payment from the local database' })
  @ApiParam({ name: 'id', format: 'uuid', description: 'Local payment ID' })
  @ApiOkResponse({
    type: PaymentResponseDto,
    examples: {
      pending: { summary: 'Recorded creation', value: example('PENDING', EXAMPLE_PIX) },
      unknown: { summary: 'Provider outcome could not be proven', value: example('UNKNOWN', null) },
    },
  })
  @ApiBadRequestResponse({
    description: 'ID is not a UUID',
    ...error(400, 'Bad Request', 'Validation failed (uuid is expected)'),
  })
  @ApiNotFoundResponse({
    description: 'No payment with this ID',
    ...error(404, 'Not Found', 'Payment not found'),
  })
  @ApiServiceUnavailableResponse({
    description: 'Storage unavailable',
    ...error(503, 'Service Unavailable', 'Payment storage is temporarily unavailable'),
  })
  async findOne(@Param('id', ParseUUIDPipe) id: string): Promise<PaymentResponseDto> {
    return toPaymentResponse(await this.payments.findById(id));
  }
}
