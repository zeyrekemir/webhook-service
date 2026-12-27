import { backoff, retryAfter, type BackoffOptions } from './backoff.ts';
import type { Send } from './sender.ts';
import type { Claimed, Store } from './store.ts';

export interface WorkerOptions {
  store: Store;
  send: Send;
  concurrency: number;
  perEndpoint: number;
  maxAttempts: number;
  /** Must be longer than the timeout of the sender. */
  leaseMs: number;
  pollMs: number;
  backoff: BackoffOptions;
  now?: () => number;
}

const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

export class Worker {
  readonly #options: WorkerOptions;
  readonly #now: () => number;
  readonly #running = new Set<Promise<void>>();
  #stopped = false;
  #wake: (() => void) | null = null;
  #loop: Promise<void> | null = null;

  constructor(options: WorkerOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  start(): void {
    this.#loop ??= this.#run();
  }

  /** Call after publishing, so the worker does not wait for the next poll. */
  wake(): void {
    this.#wake?.();
  }

  /** Takes no new work and waits for deliveries already on their way. */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.wake();
    await this.#loop;
    await Promise.all(this.#running);
  }

  async #run(): Promise<void> {
    while (!this.#stopped) {
      try {
        this.#fill();
      } catch (error) {
        // For example a locked database. The next round tries again.
        console.error('Could not claim deliveries', error);
      }
      await this.#sleep();
    }
  }

  #fill(): void {
    const { store, concurrency, perEndpoint, leaseMs } = this.#options;
    const free = concurrency - this.#running.size;
    if (free <= 0) return;
    for (const claim of store.claim({ now: this.#now(), limit: free, perEndpoint, leaseMs })) {
      const task = this.deliver(claim)
        .catch((error: unknown) => console.error(`Delivery ${claim.id} could not be saved`, error))
        .finally(() => {
          this.#running.delete(task);
          this.wake();
        });
      this.#running.add(task);
    }
  }

  #sleep(): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.#wake = null;
        resolve();
      };
      const timer = setTimeout(done, this.#options.pollMs);
      this.#wake = done;
    });
  }

  async deliver(claim: Claimed): Promise<void> {
    const { store, send } = this.#options;
    let status: number | null = null;
    let wait = 0;
    let error: string;
    try {
      const answer = await send(claim, this.#now());
      status = answer.status;
      if (status >= 200 && status < 300) {
        store.markDelivered(claim, status);
        return;
      }
      if (status === 410) {
        // "Gone": the receiver asks not to be contacted again.
        store.markFailed(claim, status, 'Endpoint is gone');
        store.deactivateEndpoint(claim.endpointId);
        return;
      }
      wait = Math.min(retryAfter(answer.retryAfter, this.#now()), MAX_RETRY_AFTER_MS);
      error = `Answered with status ${status}`;
    } catch (cause) {
      error = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
    }
    if (claim.attempt >= this.#options.maxAttempts) {
      store.markFailed(claim, status, error);
    } else {
      const delay = Math.max(wait, backoff(claim.attempt, this.#options.backoff));
      store.retryAt(claim, this.#now() + delay, status, error);
    }
  }
}
