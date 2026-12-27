import type { AddressInfo } from 'node:net';
import { createApi } from './api.ts';
import { createSender } from './sender.ts';
import { Store } from './store.ts';
import { Worker } from './worker.ts';

export interface ServiceOptions {
  database: string;
  token: string;
  port: number;
  host: string;
  allowPrivate: boolean;
  timeoutMs: number;
  maxAttempts: number;
  backoffBaseMs: number;
}

export async function startService(options: ServiceOptions): Promise<{ port: number; stop: () => Promise<void> }> {
  const store = new Store(options.database);
  const worker = new Worker({
    store,
    send: createSender(options),
    concurrency: 50,
    perEndpoint: 10,
    maxAttempts: options.maxAttempts,
    leaseMs: options.timeoutMs + 5_000,
    pollMs: 500,
    backoff: { baseMs: options.backoffBaseMs, maxMs: 60 * 60 * 1000 },
  });
  const api = createApi({ ...options, store, onPublish: () => worker.wake() });
  await new Promise<void>((resolve, reject) => {
    api.once('error', reject);
    api.listen(options.port, options.host, resolve);
  });
  worker.start();

  return {
    port: (api.address() as AddressInfo).port,
    async stop() {
      const closed = new Promise((resolve) => api.close(resolve));
      api.closeIdleConnections();
      await closed;
      await worker.stop();
      store.close();
    },
  };
}
