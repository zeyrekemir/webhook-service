/** Sends events to a receiver that fails 40 % of the time and shows that all arrive. */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { startService } from '../src/service.ts';
import { verify } from '../src/signature.ts';

const EVENTS = 1000;
const token = 'only-for-this-demo-only-for-this-demo';

let secret = '';
let calls = 0;
const arrived = new Set<string>();
const receiver = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8').on('data', (chunk: string) => (body += chunk));
  request.on('end', () => {
    calls++;
    if (Math.random() < 0.4) return void response.writeHead(503).end();
    const id = String(request.headers['webhook-id']);
    const signature = String(request.headers['webhook-signature']);
    const timestamp = Number(request.headers['webhook-timestamp']);
    if (!verify(secret, { id, timestamp, signature, body }, Date.now() / 1000)) return void response.writeHead(401).end();
    arrived.add(id);
    response.end();
  });
});
await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));

const service = await startService({
  database: ':memory:', token, port: 0, host: '127.0.0.1', allowPrivate: true, timeoutMs: 2000, maxAttempts: 20, backoffBaseMs: 10,
});
const post = async (path: string, body: unknown) => {
  const response = await fetch(`http://127.0.0.1:${service.port}${path}`, {
    method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  });
  return (await response.json()) as { secret: string };
};

({ secret } = await post('/endpoints', { url: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/` }));
const start = performance.now();
for (let i = 0; i < EVENTS; i++) await post('/events', { type: 'order.paid', data: { number: i } });
while (arrived.size < EVENTS) await new Promise((resolve) => setTimeout(resolve, 20));

console.log(`Events accepted:    ${EVENTS}`);
console.log(`Events arrived:     ${arrived.size}`);
console.log(`Requests needed:    ${calls}`);
console.log(`Time:               ${((performance.now() - start) / 1000).toFixed(1)} s`);
await service.stop();
receiver.close();
