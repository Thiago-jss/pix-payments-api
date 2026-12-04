import { timingSafeEqual } from 'node:crypto';
import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  OPERATOR_CREDENTIAL,
  OPERATOR_TOKEN_PATTERN,
  type OperatorCredential,
} from './operator-credential.js';

export const BEARER_CHALLENGE = 'Bearer realm="payments"';
/** OpenAPI security scheme name for the operator token. */
export const OPERATOR_SECURITY = 'operator-token';

/**
 * Operator authorization for the payments controller. It runs before pipes and the handler,
 * so a refused request never reaches validation, payment lookup, reservation or dispatch.
 */
@Injectable()
export class PaymentsAuthGuard implements CanActivate {
  private readonly logger = new Logger(PaymentsAuthGuard.name);

  constructor(@Inject(OPERATOR_CREDENTIAL) private readonly credential: OperatorCredential) {}

  canActivate(context: ExecutionContext): boolean {
    const http = context.switchToHttp();
    if (this.credential.kind !== 'ready') {
      this.logger.warn(`Payment request refused: operator token ${this.credential.reason}`);
      throw new ServiceUnavailableException('Payment operations are temporarily unavailable');
    }
    const candidate = presentedToken(http.getRequest<Request>().rawHeaders);
    if (candidate === undefined || !timingSafeEqual(candidate, this.credential.token)) {
      this.logger.warn('Payment request refused: missing or invalid credentials');
      http.getResponse<Response>().setHeader('WWW-Authenticate', BEARER_CHALLENGE);
      throw new UnauthorizedException('Missing or invalid credentials');
    }
    return true;
  }
}

/**
 * The token from exactly one `Authorization: Bearer <token>` line, as bytes, or undefined.
 * Raw lines are read because Node keeps only the first of repeated Authorization headers.
 * The scheme is case-insensitive; the token must have the operator token's exact shape, so
 * every candidate that reaches the comparison has the same fixed length.
 */
function presentedToken(rawHeaders: string[]): Buffer | undefined {
  const values: string[] = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (rawHeaders[i]!.toLowerCase() === 'authorization') values.push(rawHeaders[i + 1]!);
  }
  if (values.length !== 1) return undefined;
  const match = /^([A-Za-z]+) +([^ ]+)$/.exec(values[0]!);
  if (!match || match[1]!.toLowerCase() !== 'bearer') return undefined;
  if (!OPERATOR_TOKEN_PATTERN.test(match[2]!)) return undefined;
  return Buffer.from(match[2]!, 'utf8');
}
