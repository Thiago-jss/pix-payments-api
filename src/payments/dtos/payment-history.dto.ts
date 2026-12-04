import { BadRequestException } from '@nestjs/common';
import { ApiProperty, ApiSchema, PickType } from '@nestjs/swagger';
import type { HistoryPosition, PaymentSummary } from '../ports/payment-repository.port.js';
import { PaymentResponseDto, STATUSES } from './payment.dto.js';

export const LIMIT_MAX = 50;
export const LIMIT_DEFAULT = 20;
export const CURSOR_MAX = 128;
const PARAMETERS = ['status', 'limit', 'cursor'];

type Status = (typeof STATUSES)[number];

export interface HistoryQuery {
  status?: Status;
  limit: number;
  after?: HistoryPosition;
}

@ApiSchema({ name: 'PaymentSummary' })
export class PaymentSummaryDto extends PickType(PaymentResponseDto, [
  'id',
  'productId',
  'amountCents',
  'currency',
  'status',
  'simulated',
  'createdAt',
  'updatedAt',
] as const) {}

@ApiSchema({ name: 'PaymentHistoryResponse' })
export class PaymentHistoryDto {
  @ApiProperty({ type: [PaymentSummaryDto], description: 'Newest first' })
  items!: PaymentSummaryDto[];

  @ApiProperty({
    type: 'string',
    nullable: true,
    description: 'Send as `cursor`, with the same status filter, for the next page. Null on the last one.',
  })
  nextCursor!: string | null;
}

/** Explicit mapping: only these fields ever leave the API. */
export function toPaymentSummary(record: PaymentSummary): PaymentSummaryDto {
  return {
    id: record.id,
    productId: record.productId,
    amountCents: record.amountCents,
    currency: record.currency,
    status: record.status,
    simulated: true,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

/**
 * Reads the raw query string, because the framework's parser can merge or drop repeated
 * parameters. Messages are fixed and never quote the input.
 */
export function parseHistoryQuery(requestUrl: string): HistoryQuery {
  const start = requestUrl.indexOf('?');
  const entries = [...new URLSearchParams(start < 0 ? '' : requestUrl.slice(start))];
  const params = new Map(entries);
  if (params.size !== entries.length || entries.some(([name]) => !PARAMETERS.includes(name))) {
    throw new BadRequestException('Query accepts only status, limit and cursor, each at most once');
  }
  const status = parseStatus(params.get('status'));
  return {
    status,
    limit: parseLimit(params.get('limit')),
    after: parseCursor(params.get('cursor'), status),
  };
}

function parseStatus(value: string | undefined): Status | undefined {
  if (value === undefined) return undefined;
  const status = STATUSES.find((s) => s === value);
  if (!status) throw new BadRequestException('status must be one exact payment status');
  return status;
}

function parseLimit(value: string | undefined): number {
  if (value === undefined) return LIMIT_DEFAULT;
  if (!/^[1-9][0-9]?$/.test(value) || Number(value) > LIMIT_MAX) {
    throw new BadRequestException(`limit must be an integer from 1 to ${LIMIT_MAX}`);
  }
  return Number(value);
}

/** Year 0000 is excluded: JavaScript accepts it, PostgreSQL does not. */
const CURSOR_CONTENT =
  /^((?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\|([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\|([A-Z_]*)$/;

/**
 * A position in the history plus the filter it was issued for. It grants nothing, so it is not
 * signed. Milliseconds are exact: created_at is stored as timestamptz(3).
 */
export function encodeCursor(position: HistoryPosition, status: Status | undefined): string {
  const content = `${position.createdAt.toISOString()}|${position.id}|${status ?? ''}`;
  return Buffer.from(content, 'utf8').toString('base64url');
}

function parseCursor(value: string | undefined, status: Status | undefined): HistoryPosition | undefined {
  if (value === undefined) return undefined;
  const match =
    value.length <= CURSOR_MAX
      ? CURSOR_CONTENT.exec(Buffer.from(value, 'base64url').toString('utf8'))
      : null;
  const createdAt = new Date(match?.[1] ?? NaN);
  if (!match || Number.isNaN(createdAt.getTime())) {
    throw new BadRequestException('cursor is not valid');
  }
  if (match[3] !== (status ?? '')) {
    throw new BadRequestException('cursor does not match the status filter');
  }
  const position = { createdAt, id: match[2]! };
  // Re-encoding rejects every other spelling: rolled-over dates, padding, stray characters.
  if (encodeCursor(position, status) !== value) {
    throw new BadRequestException('cursor is not valid');
  }
  return position;
}
