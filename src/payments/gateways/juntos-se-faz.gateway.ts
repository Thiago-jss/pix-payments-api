import type {
  CreatedStatus,
  CreatePixRequest,
  GatewayOutcome,
  PaymentGateway,
} from '../ports/payment-gateway.port.js';

export type HttpTransport = (url: string, init: RequestInit) => Promise<Response>;

export interface JuntosSeFazGatewayOptions {
  token: string | undefined;
  /** Test seam only; production uses the global fetch. */
  transport?: HttpTransport;
  timeoutMs?: number;
}

/** Fixed target: never derived from configuration or input. */
const TARGET = 'https://www.juntosefaz.com.br/gateway/api/v1/payments';
/** Covers connecting, sending and reading the whole response. */
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 16 * 1024;
/** RFC 6750 b64token, bounded. */
const TOKEN_PATTERN = /^[A-Za-z0-9\-._~+/]{1,4096}=*$/;
const PROVIDER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
/** Documented non-payable format: this prefix followed by the resource's own ID. */
const SIMULATED_PIX_PREFIX = 'SIMULATED_PIX_NOT_PAYABLE_';
/** A Map, so inherited names such as "constructor" can never match. */
const STATUS: ReadonlyMap<string, CreatedStatus> = new Map([
  ['pending', 'PENDING'],
  ['approved', 'APPROVED'],
  ['declined', 'DECLINED'],
  ['failed', 'FAILED'],
]);

class ResponseTooLarge extends Error {}

const ambiguous = (reason: string): GatewayOutcome => ({ kind: 'ambiguous', reason });

export class JuntosSeFazGateway implements PaymentGateway {
  private readonly token: string | undefined;
  private readonly transport: HttpTransport;
  private readonly timeoutMs: number;

  constructor(options: JuntosSeFazGatewayOptions) {
    this.token = options.token;
    this.transport = options.transport ?? ((url, init) => fetch(url, init));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  isConfigured(): boolean {
    return typeof this.token === 'string' && TOKEN_PATTERN.test(this.token);
  }

  async createPix(request: CreatePixRequest): Promise<GatewayOutcome> {
    if (!this.isConfigured()) {
      return ambiguous('not configured; nothing sent');
    }
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    try {
      const response = await this.transport(TARGET, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.token}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        // The provider takes a decimal amount in reais; cents stop at this boundary.
        body: JSON.stringify({
          amount: request.amountCents / 100,
          currency: request.currency,
          method: 'pix',
          reference: request.reference,
        }),
        redirect: 'manual',
        signal: controller.signal,
      });
      const text = await readBounded(response);
      return interpret(response.status, text, request);
    } catch (error) {
      if (timedOut) return { kind: 'timeout' };
      return ambiguous(
        error instanceof ResponseTooLarge ? 'response too large' : 'transport failure',
      );
    } finally {
      clearTimeout(timer);
      controller.abort(); // releases the connection on every early exit
    }
  }
}

async function readBounded(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new ResponseTooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function interpret(status: number, text: string, request: CreatePixRequest): GatewayOutcome {
  const body = parseObject(text);
  // Only the documented pre-creation rejections prove that nothing was created.
  if (status === 401 && body?.error === 'invalid_token') {
    return { kind: 'rejected', reason: 'invalid_token' };
  }
  if (status === 422 && body?.error === 'invalid_amount') {
    return { kind: 'rejected', reason: 'invalid_amount' };
  }
  if (status !== 201) return ambiguous(`unexpected HTTP ${status}`);
  if (!body) return ambiguous('success body is not a JSON object');

  const id = body.id;
  const mapped = typeof body.status === 'string' ? STATUS.get(body.status) : undefined;
  const checks: [boolean, string][] = [
    [body.environment === 'staging', 'environment is not staging'],
    [body.simulated === true, 'not marked simulated'],
    [body.reference === request.reference, 'reference mismatch'],
    [
      typeof body.amount === 'number' && body.amount === request.amountCents / 100,
      'amount mismatch',
    ],
    [body.currency === request.currency, 'currency mismatch'],
    [body.method === 'pix', 'method mismatch'],
    [typeof id === 'string' && PROVIDER_ID_PATTERN.test(id), 'invalid provider id'],
    [mapped !== undefined, 'unknown status'],
    [body.pix_code === `${SIMULATED_PIX_PREFIX}${String(id)}`, 'pix code not the simulated format'],
  ];
  const failed = checks.find(([ok]) => !ok);
  if (failed) return ambiguous(failed[1]);

  return {
    kind: 'created',
    providerPaymentId: id as string,
    status: mapped!,
    pixCode: body.pix_code as string,
  };
}
