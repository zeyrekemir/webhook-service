import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { startService } from '../src/service.ts';
import { startReceiver, temporaryFolder, until } from './helpers.ts';

const token = 'test-token-for-local-tests-only-0123456789';

function client(port: number) {
  return async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...headers },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
}

async function setup(t: TestContext, allowPrivate = true) {
  const service = await startService({
    database: ':memory:', token, port: 0, host: '127.0.0.1', allowPrivate, timeoutMs: 500, maxAttempts: 3, backoffBaseMs: 5,
  });
  t.after(service.stop);
  return client(service.port);
}

test('accepts an event and delivers it', async (t) => {
  let received = 0;
  const receiver = await startReceiver((_message, response) => { received++; response.end(); });
  t.after(receiver.close);
  const call = await setup(t);
  const endpoint = await call('POST', '/endpoints', { url: receiver.url });
  assert.equal(endpoint.status, 201);
  assert.match(String(endpoint.body.secret), /^whsec_/);

  const event = { type: 'order.paid', data: { id: 1 } };
  const first = await call('POST', '/events', event, { 'idempotency-key': 'a' });
  const again = await call('POST', '/events', event, { 'idempotency-key': 'a' });
  assert.deepEqual([first.status, again.status], [202, 200]);
  assert.equal(first.body.id, again.body.id);
  assert.equal((await call('POST', '/events', { ...event, data: 2 }, { 'idempotency-key': 'a' })).status, 409);
  await until(() => received === 1);
});

test('refuses wrong requests', async (t) => {
  const call = await setup(t, false);
  const status = async (...request: Parameters<typeof call>) => (await call(...request)).status;
  assert.equal(await status('GET', '/deliveries', undefined, { authorization: 'Bearer wrong' }), 401);
  assert.equal(await status('POST', '/endpoints', { url: 'https://169.254.169.254/latest' }), 422);
  assert.equal(await status('POST', '/endpoints', { url: 5 }), 400);
  assert.equal(await status('POST', '/events', '{broken'), 400);
  assert.equal(await status('POST', '/events', '[]'), 400);
  assert.equal(await status('POST', '/events', { type: 'a b', data: 1 }), 400);
  assert.equal(await status('POST', '/events', { type: 'a', data: 'x'.repeat(300_000) }), 413);
  assert.equal(await status('GET', '/deliveries?status=other'), 400);
  assert.equal(await status('POST', '/deliveries/7/retry'), 404);
  assert.equal(await status('GET', '/nothing'), 404);
});

test('loses nothing when the process is killed again and again', { timeout: 60_000 }, async (t) => {
  const folder = temporaryFolder();
  const seen = new Set<string>();
  const receiver = await startReceiver(({ headers }, response) => {
    // Slow enough that every kill hits deliveries on their way.
    setTimeout(() => {
      seen.add(String(headers['webhook-id']));
      response.end();
    }, 20);
  });
  let child = await launch(folder.path);
  t.after(async () => {
    await kill(child.process);
    receiver.close();
    folder.remove();
  });

  await child.call('POST', '/endpoints', { url: receiver.url });
  const accepted = new Set<string>();
  for (let round = 0; round < 4; round++) {
    const answers = await Promise.all(
      Array.from({ length: 50 }, (_, i) => child.call('POST', '/events', { type: 'order.paid', data: { round, i } })),
    );
    for (const answer of answers) accepted.add(String(answer.body.id));
    await kill(child.process);
    child = await launch(folder.path);
  }
  assert.equal(accepted.size, 200);
  await until(() => [...accepted].every((id) => seen.has(id)), 30_000);
});

async function launch(folder: string) {
  const process_ = spawn(process.execPath, ['src/main.ts'], {
    env: { ...process.env, API_TOKEN: token, PORT: '0', DATABASE: join(folder, 'test.db'), ALLOW_PRIVATE_TARGETS: 'true', TIMEOUT_MS: '1000', BACKOFF_BASE_MS: '20' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const [line] = (await once(process_.stdout, 'data')) as [Buffer];
  return { process: process_, call: client(Number(/port (\d+)/.exec(line.toString())![1])) };
}

/** SIGKILL gives the process no chance to clean up. */
async function kill(child: Awaited<ReturnType<typeof launch>>['process']): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGKILL');
  await once(child, 'exit');
}
