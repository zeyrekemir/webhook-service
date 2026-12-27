import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { parseTarget, publicLookup } from './address.ts';
import { sign } from './signature.ts';
import type { Claimed } from './store.ts';

export interface Answer {
  status: number;
  retryAfter: string | undefined;
}

export type Send = (claim: Claimed, now: number) => Promise<Answer>;

export interface SenderOptions {
  timeoutMs: number;
  /** Only for local development: allows http and private addresses. */
  allowPrivate: boolean;
}

export function createSender({ timeoutMs, allowPrivate }: SenderOptions): Send {
  return (claim, now) => {
    const url = parseTarget(claim.url, allowPrivate);
    const timestamp = Math.floor(now / 1000);
    const body = JSON.stringify({
      id: claim.eventId,
      type: claim.type,
      createdAt: new Date(claim.createdAt).toISOString(),
      data: JSON.parse(claim.payload) as unknown,
    });
    const request = url.protocol === 'https:' ? httpsRequest : httpRequest;

    return new Promise((resolve, reject) => {
      const outgoing = request(
        url,
        {
          method: 'POST',
          // Covers the whole exchange, so a receiver cannot stall by sending slowly.
          signal: AbortSignal.timeout(timeoutMs),
          ...(allowPrivate ? {} : { lookup: publicLookup }),
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
            'user-agent': 'webhook-zusteller',
            // Stays the same on every attempt, so receivers can drop repeats.
            'webhook-id': claim.eventId,
            'webhook-timestamp': timestamp,
            'webhook-signature': sign(claim.secret, claim.eventId, timestamp, body),
          },
        },
        (response) => {
          // The status is all that counts. Redirects are not followed.
          resolve({ status: response.statusCode ?? 0, retryAfter: response.headers['retry-after'] });
          response.on('error', () => undefined);
          response.destroy();
        },
      );
      outgoing.on('error', reject);
      outgoing.end(body);
    });
  };
}
