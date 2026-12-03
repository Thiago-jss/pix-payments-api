import { ArgumentsHost, Catch, HttpException } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { STATUS_CODES } from 'node:http';

/** Error types body-parser sets on what it throws (see body-parser/lib/read.js). */
const BODY_PARSER_TYPES = new Set([
  'charset.unsupported',
  'encoding.unsupported',
  'entity.parse.failed',
  'entity.too.large',
  'entity.verify.failed',
  'parameters.too.many',
  'request.aborted',
  'request.size.invalid',
  'stream.encoding.set',
  'stream.not.readable',
]);

const FIXED_MESSAGES: ReadonlyMap<string, string> = new Map([
  ['entity.parse.failed', 'Malformed JSON request body'],
  ['entity.too.large', 'Request body is too large'],
]);

/**
 * The Express adapter turns body-parser failures into HttpExceptions before any filter runs,
 * using the parser's own message: for malformed JSON that message quotes the submitted body,
 * and other parser messages can quote request headers. Only exceptions caused by a body-parser
 * error are rewritten, keeping their status with a fixed message; every other exception goes to
 * the default handling unchanged. Nothing here logs the request or the cause.
 */
@Catch(HttpException)
export class BodyParserErrorFilter extends BaseExceptionFilter {
  catch(exception: HttpException, host: ArgumentsHost): void {
    const type = bodyParserType(exception.cause);
    if (type === undefined) {
      super.catch(exception, host);
      return;
    }
    const status = exception.getStatus();
    const error = STATUS_CODES[status] ?? 'Bad Request';
    const message = FIXED_MESSAGES.get(type) ?? error;
    super.catch(new HttpException({ statusCode: status, message, error }, status), host);
  }
}

function bodyParserType(cause: unknown): string | undefined {
  if (!(cause instanceof Error)) return undefined;
  const { type } = cause as Error & { type?: unknown };
  return typeof type === 'string' && BODY_PARSER_TYPES.has(type) ? type : undefined;
}
