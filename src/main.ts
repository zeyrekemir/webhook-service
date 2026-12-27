import { startService } from './service.ts';

const token = process.env.API_TOKEN ?? '';
if (token.length < 32) {
  console.error('Set API_TOKEN to a random value with at least 32 characters.');
  process.exit(1);
}

const service = await startService({
  database: process.env.DATABASE ?? 'webhooks.db',
  token,
  port: Number(process.env.PORT ?? 8080),
  host: process.env.HOST ?? '127.0.0.1',
  allowPrivate: process.env.ALLOW_PRIVATE_TARGETS === 'true',
  timeoutMs: Number(process.env.TIMEOUT_MS ?? 10_000),
  maxAttempts: Number(process.env.MAX_ATTEMPTS ?? 12),
  backoffBaseMs: Number(process.env.BACKOFF_BASE_MS ?? 5_000),
});
console.log(`Listening on port ${service.port}`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    console.log('Finishing deliveries on their way');
    void service.stop().then(() => process.exit(0));
  });
}
