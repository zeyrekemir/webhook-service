import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ForbiddenTargetError, isPublicAddress, parseTarget, publicLookup } from '../src/address.ts';
import { backoff, retryAfter } from '../src/backoff.ts';
import { sign, verify } from '../src/signature.ts';

test('the delay doubles up to the maximum and is random below it', () => {
  const options = { baseMs: 1000, maxMs: 10_000 };
  assert.deepEqual([1, 2, 3, 4, 5].map((n) => backoff(n, options, () => 1)), [1000, 2000, 4000, 8000, 10_000]);
  assert.equal(backoff(3, options, () => 0.25), 1000);
});

test('Retry-After is read in both forms', () => {
  const now = Date.parse('2026-12-27T10:00:00Z');
  assert.equal(retryAfter('120', now), 120_000);
  assert.equal(retryAfter('Sun, 27 Dec 2026 10:00:30 GMT', now), 30_000);
  assert.equal(retryAfter('Sun, 27 Dec 2026 09:00:00 GMT', now), 0);
  assert.equal(retryAfter('soon', now), 0);
  assert.equal(retryAfter(undefined, now), 0);
});

test('a signature covers id, time and body', () => {
  const message = { id: 'evt', timestamp: 1000, body: '{"a":1}', signature: sign('secret', 'evt', 1000, '{"a":1}') };
  assert.equal(verify('secret', message, 1100), true);
  assert.equal(verify('other', message, 1100), false);
  assert.equal(verify('secret', { ...message, body: '{"a":2}' }, 1100), false);
  assert.equal(verify('secret', { ...message, id: 'evt2' }, 1100), false);
  assert.equal(verify('secret', message, 1301), false);
  assert.equal(verify('secret', { ...message, timestamp: NaN }, 1100), false);
});

for (const address of ['127.0.0.1', '10.1.2.3', '172.31.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
  '255.255.255.255', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::', 'localhost']) {
  test(`${address} is not public`, () => assert.equal(isPublicAddress(address), false));
}
for (const address of ['1.1.1.1', '172.32.0.1', '2606:4700:4700::1111']) {
  test(`${address} is public`, () => assert.equal(isPublicAddress(address), true));
}

for (const url of ['http://example.com', 'ftp://example.com', 'https://user:pw@example.com', 'https://127.0.0.1', 'https://[::1]/',
  'https://2130706433/', 'https://0x7f.1/', 'nonsense']) {
  test(`${url} is refused as a target`, () => assert.throws(() => parseTarget(url, false), ForbiddenTargetError));
}

test('a name that points to a private address is refused when connecting', async () => {
  const error = await new Promise((resolve) => publicLookup('localhost', {}, resolve));
  assert.ok(error instanceof ForbiddenTargetError);
});
