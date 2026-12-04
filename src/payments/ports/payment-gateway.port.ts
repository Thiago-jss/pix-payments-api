export const PAYMENT_GATEWAY = Symbol('PAYMENT_GATEWAY');

export interface CreatePixRequest {
  /** Local payment UUID, sent as the provider reference. */
  reference: string;
  amountCents: number;
  currency: 'BRL';
}

/** Provider statuses we accept on creation, already mapped to ours. */
export type CreatedStatus = 'PENDING' | 'APPROVED' | 'DECLINED' | 'FAILED';

/**
 * Every way a single creation attempt can end. The adapter never throws:
 * anything it cannot prove is reported as `timeout` or `ambiguous`.
 */
export type GatewayOutcome =
  | {
      kind: 'created';
      providerPaymentId: string;
      status: CreatedStatus;
      pixCode: string;
    }
  /** Documented rejection that proves nothing was created. */
  | { kind: 'rejected'; reason: 'invalid_token' | 'invalid_amount' }
  | { kind: 'timeout' }
  | { kind: 'ambiguous'; reason: string };

export interface PaymentGateway {
  /** False when the credential is missing or malformed. */
  isConfigured(): boolean;
  /** Sends exactly one creation request; never retries. */
  createPix(request: CreatePixRequest): Promise<GatewayOutcome>;
}
