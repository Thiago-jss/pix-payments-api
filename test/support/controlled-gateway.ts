import type {
  CreatePixRequest,
  GatewayOutcome,
  PaymentGateway,
} from '../../src/payments/ports/payment-gateway.port.js';

/** Synthetic provider ID derived from the local reference. */
export const providerIdFor = (reference: string) =>
  `payments_${reference.replaceAll('-', '').slice(0, 16)}`;

export const createdOutcome = (request: CreatePixRequest): GatewayOutcome => {
  const providerPaymentId = providerIdFor(request.reference);
  return {
    kind: 'created',
    providerPaymentId,
    status: 'PENDING',
    pixCode: `SIMULATED_PIX_NOT_PAYABLE_${providerPaymentId}`,
  };
};

/** Test-only gateway: records every dispatch and lets the test decide the outcome. */
export class ControlledGateway implements PaymentGateway {
  readonly calls: CreatePixRequest[] = [];
  configured = true;
  respond: (request: CreatePixRequest) => Promise<GatewayOutcome> = async (
    request,
  ) => createdOutcome(request);

  isConfigured(): boolean {
    return this.configured;
  }

  async createPix(request: CreatePixRequest): Promise<GatewayOutcome> {
    this.calls.push(request);
    return this.respond(request);
  }
}

/** A promise the test resolves by hand. */
export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
