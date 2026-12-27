import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createSender } from '../src/sender.ts';
import { verify } from '../src/signature.ts';
import { Store } from '../src/store.ts';
import { Worker, type WorkerOptions } from '../src/worker.ts';
import { startReceiver, until, type Message } from './helpers.ts';

function setup(t: TestContext, options: Partial<WorkerOptions> = {}) {
  const store = new Store(':memory:');
  const worker = new Worker({
    store,
    send: createSender({ timeoutMs: 300, allowPrivate: true }),
    concurrency: 20, perEndpoint: 5, maxAttempts: 4, leaseMs: 5000, pollMs: 10,
    backoff: { baseMs: 5, maxMs: 20 },
    ...options,
  });
  worker.start();
  t.after(async () => {
    await worker.stop();
    store.close();
  });
  return store;
}

test('delivers a signed message', async (t) => {
  const messages: Message[] = [];
  const receiver = await startReceiver((message, response) => { messages.push(message); response.end(); });
  t.after(receiver.close);
  const store = setup(t);
  const { secret } = store.addEndpoint(receiver.url);
  const { id } = store.publish('order.paid', '{"total":"19.90"}', Date.now());
  await until(() => store.counts().delivered === 1);

  const { headers, body } = messages[0]!;
  const received = {
    id: String(headers['webhook-id']), timestamp: Number(headers['webhook-timestamp']),
    signature: String(headers['webhook-signature']), body,
  };
  assert.equal(verify(secret, received, Date.now() / 1000), true);
  assert.equal(received.id, id);
  assert.deepEqual(JSON.parse(body).data, { total: '19.90' });
});

test('tries again after errors, always with the same id', async (t) => {
  const ids: unknown[] = [];
  const receiver = await startReceiver(({ headers }, response) => {
    ids.push(headers['webhook-id']);
    response.writeHead(ids.length < 3 ? 503 : 204).end();
  });
  t.after(receiver.close);
  const store = setup(t);
  store.addEndpoint(receiver.url);
  store.publish('order.paid', '{}', Date.now());
  await until(() => store.counts().delivered === 1);
  assert.equal(ids.length, 3);
  assert.equal(new Set(ids).size, 1);
});

test('gives up after the last attempt and keeps the reason', async (t) => {
  let calls = 0;
  const receiver = await startReceiver((_message, response) => { calls++; response.writeHead(500).end(); });
  t.after(receiver.close);
  const store = setup(t);
  store.addEndpoint(receiver.url);
  store.publish('order.paid', '{}', Date.now());
  await until(() => store.counts().failed === 1);
  assert.equal(calls, 4);
  assert.equal(store.deliveries('failed')[0]!.lastStatus, 500);
});

test('does not follow redirects', async (t) => {
  const receiver = await startReceiver((_message, response) => response.writeHead(302, { location: 'http://127.0.0.1:1/' }).end());
  t.after(receiver.close);
  const store = setup(t, { maxAttempts: 1 });
  store.addEndpoint(receiver.url);
  store.publish('order.paid', '{}', Date.now());
  await until(() => store.counts().failed === 1);
  assert.equal(store.deliveries('failed')[0]!.lastStatus, 302);
});

test('waits as long as Retry-After asks', async (t) => {
  const receiver = await startReceiver((_message, response) => response.writeHead(429, { 'retry-after': '60' }).end());
  t.after(receiver.close);
  const store = setup(t);
  store.addEndpoint(receiver.url);
  const start = Date.now();
  store.publish('order.paid', '{}', start);
  await until(() => store.deliveries('pending')[0]?.lastStatus === 429);
  assert.ok(store.deliveries('pending')[0]!.nextAttemptAt >= start + 60_000);
});

test('stops contacting an endpoint that is gone', async (t) => {
  let calls = 0;
  const receiver = await startReceiver((_message, response) => { calls++; response.writeHead(410).end(); });
  t.after(receiver.close);
  const store = setup(t);
  store.addEndpoint(receiver.url);
  store.publish('order.paid', '{}', Date.now());
  await until(() => store.counts().failed === 1);
  store.publish('order.paid', '{}', Date.now());
  assert.equal(calls, 1);
  assert.equal(store.counts().pending, 0);
});

test('a silent endpoint does not hold up the others', async (t) => {
  const silent = await startReceiver(() => undefined);
  let fast = 0;
  const quick = await startReceiver((_message, response) => { fast++; response.end(); });
  t.after(() => { silent.close(); quick.close(); });
  const store = setup(t, { concurrency: 6 });
  store.addEndpoint(silent.url);
  store.addEndpoint(quick.url);
  const start = Date.now();
  for (let i = 0; i < 40; i++) store.publish('order.paid', '{}', start);
  await until(() => fast === 40);
  assert.ok(Date.now() - start < 300, 'finished before the first timeout of the silent endpoint');
});
