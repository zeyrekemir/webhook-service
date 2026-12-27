import { createServer, type IncomingMessage, type Server } from 'node:http';
import { ForbiddenTargetError, parseTarget } from './address.ts';
import { safeEqual } from './signature.ts';
import { IdempotencyConflictError, type DeliveryStatus, type Store } from './store.ts';

export interface ApiOptions {
  store: Store;
  token: string;
  allowPrivate: boolean;
  onPublish: () => void;
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const MAX_BODY_BYTES = 256 * 1024;
const STATUSES: readonly string[] = ['pending', 'sending', 'delivered', 'failed'] satisfies DeliveryStatus[];

interface Reply {
  status: number;
  body: unknown;
}

export function createApi(options: ApiOptions): Server {
  return createServer((request, response) => {
    void handle(request, options)
      .catch(toErrorReply)
      .then(({ status, body }) => {
        response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        response.end(JSON.stringify(body));
      });
  });
}

function toErrorReply(error: unknown): Reply {
  if (error instanceof HttpError) return { status: error.status, body: { error: error.message } };
  if (error instanceof ForbiddenTargetError) return { status: 422, body: { error: error.message } };
  if (error instanceof IdempotencyConflictError) return { status: 409, body: { error: error.message } };
  console.error(error);
  return { status: 500, body: { error: 'Internal error' } };
}

async function handle(request: IncomingMessage, { store, token, allowPrivate, onPublish }: ApiOptions): Promise<Reply> {
  const { pathname, searchParams } = new URL(request.url ?? '/', 'http://localhost');
  const route = `${request.method} ${pathname}`;
  if (route === 'GET /health') return { status: 200, body: { status: 'ok' } };

  if (!safeEqual(request.headers.authorization ?? '', `Bearer ${token}`)) throw new HttpError(401, 'Token is missing or wrong');

  switch (route) {
    case 'POST /endpoints': {
      const { url } = await readObject(request);
      if (typeof url !== 'string') throw new HttpError(400, 'url must be a string');
      // The secret is shown only in this answer.
      return { status: 201, body: store.addEndpoint(parseTarget(url, allowPrivate).href) };
    }
    case 'POST /events': {
      const { type, data } = await readObject(request);
      if (typeof type !== 'string' || !/^[a-z0-9_.-]{1,100}$/i.test(type)) throw new HttpError(400, 'type is missing or not valid');
      if (data === undefined) throw new HttpError(400, 'data is missing');
      const key = request.headers['idempotency-key'];
      if (Array.isArray(key) || (key?.length ?? 0) > 200) throw new HttpError(400, 'Idempotency-Key is too long');
      const { id, created } = store.publish(type, JSON.stringify(data), Date.now(), key || null);
      if (created) onPublish();
      return { status: created ? 202 : 200, body: { id } };
    }
    case 'GET /deliveries': {
      const status = searchParams.get('status') ?? 'failed';
      if (!STATUSES.includes(status)) throw new HttpError(400, `status must be one of ${STATUSES.join(', ')}`);
      return { status: 200, body: { counts: store.counts(), deliveries: store.deliveries(status as DeliveryStatus) } };
    }
  }

  const retry = /^POST \/deliveries\/(\d{1,15})\/retry$/.exec(route);
  if (retry) {
    if (!store.retryNow(Number(retry[1]), Date.now())) throw new HttpError(404, 'There is no failed delivery with this number');
    onPublish();
    return { status: 202, body: { status: 'pending' } };
  }
  throw new HttpError(404, 'Not found');
}

async function readObject(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'Body is larger than 256 KB');
    chunks.push(chunk);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Body is not valid JSON');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new HttpError(400, 'Body must be a JSON object');
  return body as Record<string, unknown>;
}
