import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IdempotencyConflictError, Store } from '../src/store.ts';

const options = { limit: 100, perEndpoint: 100, leaseMs: 1000 };

function setup(endpoints = 1) {
  const store = new Store(':memory:');
  const ids = Array.from({ length: endpoints }, (_, i) => store.addEndpoint(`https://example.com/${i}`).id);
  return { store, ids };
}

test('every endpoint gets its own delivery', () => {
  const { store } = setup(3);
  store.publish('order.paid', '{}', 0);
  assert.equal(store.claim({ ...options, now: 0 }).length, 3);
});

test('a claimed delivery is not handed out twice', () => {
  const { store } = setup();
  store.publish('order.paid', '{}', 0);
  assert.equal(store.claim({ ...options, now: 0 }).length, 1);
  assert.equal(store.claim({ ...options, now: 999 }).length, 0);
});

test('a worker that lost its lease cannot overwrite the result', () => {
  const { store } = setup();
  store.publish('order.paid', '{}', 0);
  const [first] = store.claim({ ...options, now: 0 });
  const [second] = store.claim({ ...options, now: 1000 });
  assert.equal(second!.attempt, 2);
  assert.equal(store.markFailed(first!, null, 'late'), false);
  assert.equal(store.markDelivered(second!, 200), true);
  assert.equal(store.counts().delivered, 1);
});

test('one endpoint cannot take all places', () => {
  const { store, ids } = setup(2);
  for (let i = 0; i < 20; i++) store.publish('order.paid', '{}', i);
  const claims = store.claim({ now: 100, limit: 100, perEndpoint: 5, leaseMs: 1000 });
  for (const id of ids) assert.equal(claims.filter((claim) => claim.endpointId === id).length, 5);
  assert.equal(store.claim({ now: 100, limit: 100, perEndpoint: 5, leaseMs: 1000 }).length, 0);
});

test('the same Idempotency-Key creates one event', () => {
  const { store } = setup();
  const first = store.publish('order.paid', '{"a":1}', 0, 'key');
  assert.deepEqual(store.publish('order.paid', '{"a":1}', 5, 'key'), { id: first.id, created: false });
  assert.throws(() => store.publish('order.paid', '{"a":2}', 5, 'key'), IdempotencyConflictError);
  assert.equal(store.counts().pending, 1);
});

test('only failed deliveries can be sent again by hand', () => {
  const { store } = setup();
  store.publish('order.paid', '{}', 0);
  const [claim] = store.claim({ ...options, now: 0 });
  assert.equal(store.retryNow(claim!.id, 0), false);
  store.markFailed(claim!, 500, 'broken');
  assert.equal(store.retryNow(claim!.id, 0), true);
  assert.equal(store.claim({ ...options, now: 0 })[0]!.attempt, 1);
});
