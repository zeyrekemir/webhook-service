import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Signature as in the Standard Webhooks specification: HMAC-SHA256 over
 * "id.timestamp.body". Receivers can check who sent a message, and the signed
 * timestamp keeps old messages from being replayed.
 */
export function sign(secret: string, id: string, timestamp: number, body: string): string {
  const digest = createHmac('sha256', secret).update(`${id}.${timestamp}.${body}`).digest('base64');
  return `v1,${digest}`;
}

export interface Received {
  id: string;
  timestamp: number;
  body: string;
  signature: string;
}

/** What a receiver does. Used by the demo and the tests. */
export function verify(secret: string, message: Received, nowSeconds: number, tolerance = 300): boolean {
  if (!(Math.abs(nowSeconds - message.timestamp) <= tolerance)) return false;
  return safeEqual(message.signature, sign(secret, message.id, message.timestamp, message.body));
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
