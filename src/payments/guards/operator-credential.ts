export const OPERATOR_CREDENTIAL = Symbol('OPERATOR_CREDENTIAL');

/** 32 random bytes as lowercase hex, compared case-sensitively. */
export const OPERATOR_TOKEN_PATTERN = /^[0-9a-f]{64}$/;

export type OperatorCredential =
  | { kind: 'ready'; token: Buffer }
  /** Fixed reasons only: never the configured value. */
  | { kind: 'unavailable'; reason: 'missing' | 'malformed' | 'reused' };

/**
 * Reads PAYMENTS_API_TOKEN once. Anything but a well-formed token of its own makes payment
 * operations fail closed; it never prevents startup, so health and docs stay available.
 */
export function loadOperatorCredential(env: NodeJS.ProcessEnv): OperatorCredential {
  const token = env.PAYMENTS_API_TOKEN;
  if (!token) return { kind: 'unavailable', reason: 'missing' };
  if (!OPERATOR_TOKEN_PATTERN.test(token)) return { kind: 'unavailable', reason: 'malformed' };
  // The provider credential is never operator authority, not even by configuration.
  if (token === env.JUNTOS_GATEWAY_TOKEN) return { kind: 'unavailable', reason: 'reused' };
  return { kind: 'ready', token: Buffer.from(token, 'utf8') };
}
