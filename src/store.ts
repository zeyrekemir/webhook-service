import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export type DeliveryStatus = 'pending' | 'sending' | 'delivered' | 'failed';

export interface Endpoint {
  id: string;
  url: string;
  secret: string;
}

export interface Claimed {
  id: number;
  /** Rises with every claim. A worker that lost its lease holds an old number. */
  attempt: number;
  eventId: string;
  type: string;
  payload: string;
  createdAt: number;
  endpointId: string;
  url: string;
  secret: string;
}

export interface Delivery {
  id: number;
  eventId: string;
  endpointId: string;
  status: DeliveryStatus;
  attempts: number;
  nextAttemptAt: number;
  lastStatus: number | null;
  lastError: string | null;
}

export interface ClaimOptions {
  now: number;
  limit: number;
  perEndpoint: number;
  leaseMs: number;
}

export class IdempotencyConflictError extends Error {
  override name = 'IdempotencyConflictError';
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS endpoints (
    id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    secret TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1
  ) STRICT;
  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    payload TEXT NOT NULL,
    idempotency_key TEXT UNIQUE,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS deliveries (
    id INTEGER PRIMARY KEY,
    event_id TEXT NOT NULL REFERENCES events(id),
    endpoint_id TEXT NOT NULL REFERENCES endpoints(id),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'delivered', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    -- pending: when to try next. sending: when the lease of the worker ends.
    next_attempt_at INTEGER NOT NULL,
    last_status INTEGER,
    last_error TEXT,
    UNIQUE (event_id, endpoint_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS deliveries_due ON deliveries (next_attempt_at) WHERE status IN ('pending', 'sending');
  CREATE INDEX IF NOT EXISTS deliveries_by_endpoint ON deliveries (endpoint_id, status);
`;

export class Store {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    // FULL: a confirmed event survives even a power failure.
    this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.#db.exec(SCHEMA);
  }

  addEndpoint(url: string): Endpoint {
    const endpoint = { id: randomUUID(), url, secret: `whsec_${randomBytes(32).toString('base64url')}` };
    this.#db.prepare('INSERT INTO endpoints (id, url, secret) VALUES (?, ?, ?)').run(endpoint.id, url, endpoint.secret);
    return endpoint;
  }

  /**
   * Stores the event and one delivery per endpoint in a single transaction.
   * The caller gets an answer only once both are on disk.
   */
  publish(type: string, payload: string, now: number, key: string | null = null): { id: string; created: boolean } {
    return this.#transaction(() => {
      if (key !== null) {
        const known = this.#db.prepare('SELECT id, type, payload FROM events WHERE idempotency_key = ?').get(key);
        if (known) {
          if (known.type !== type || known.payload !== payload) {
            throw new IdempotencyConflictError('This Idempotency-Key was used for a different event');
          }
          return { id: known.id as string, created: false };
        }
      }
      const id = randomUUID();
      this.#db
        .prepare('INSERT INTO events (id, type, payload, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, type, payload, key, now);
      this.#db
        .prepare('INSERT INTO deliveries (event_id, endpoint_id, next_attempt_at) SELECT ?, id, ? FROM endpoints WHERE active = 1')
        .run(id, now);
      return { id, created: true };
    });
  }

  /**
   * Hands due deliveries to a worker for a limited time. If the worker dies,
   * the lease runs out and the delivery is due again. The limit per endpoint
   * keeps one slow receiver from taking all places.
   */
  claim({ now, limit, perEndpoint, leaseMs }: ClaimOptions): Claimed[] {
    const rows = this.#db
      .prepare(
        `UPDATE deliveries SET status = 'sending', attempts = attempts + 1, next_attempt_at = :lease
         WHERE id IN (
           SELECT id FROM (
             SELECT d.id, d.next_attempt_at,
               ROW_NUMBER() OVER (PARTITION BY d.endpoint_id ORDER BY d.next_attempt_at, d.id)
               + (SELECT COUNT(*) FROM deliveries s
                  WHERE s.endpoint_id = d.endpoint_id AND s.status = 'sending' AND s.next_attempt_at > :now) AS place
             FROM deliveries d JOIN endpoints e ON e.id = d.endpoint_id
             WHERE d.status IN ('pending', 'sending') AND d.next_attempt_at <= :now AND e.active = 1
           )
           WHERE place <= :perEndpoint ORDER BY next_attempt_at, id LIMIT :limit
         )
         RETURNING id`,
      )
      .all({ lease: now + leaseMs, now, perEndpoint, limit });
    const read = this.#db.prepare(
      `SELECT d.id, d.attempts AS attempt, d.event_id AS eventId, e.type, e.payload, e.created_at AS createdAt,
              p.id AS endpointId, p.url, p.secret
       FROM deliveries d JOIN events e ON e.id = d.event_id JOIN endpoints p ON p.id = d.endpoint_id WHERE d.id = ?`,
    );
    return rows.map((row) => ({ ...read.get(row.id!) }) as unknown as Claimed);
  }

  /** Each of the following changes nothing if another worker took over. */
  markDelivered(claim: Claimed, status: number): boolean {
    return this.#finish(claim, 'delivered', 0, status, null);
  }

  retryAt(claim: Claimed, at: number, status: number | null, error: string): boolean {
    return this.#finish(claim, 'pending', at, status, error);
  }

  markFailed(claim: Claimed, status: number | null, error: string): boolean {
    return this.#finish(claim, 'failed', 0, status, error);
  }

  deactivateEndpoint(id: string): void {
    this.#db.prepare('UPDATE endpoints SET active = 0 WHERE id = ?').run(id);
  }

  /** Puts a failed delivery back in line with a fresh set of attempts. */
  retryNow(deliveryId: number, now: number): boolean {
    const result = this.#db
      .prepare("UPDATE deliveries SET status = 'pending', attempts = 0, next_attempt_at = ? WHERE id = ? AND status = 'failed'")
      .run(now, deliveryId);
    return result.changes === 1;
  }

  deliveries(status: DeliveryStatus, limit = 100): Delivery[] {
    return this.#db
      .prepare(
        `SELECT id, event_id AS eventId, endpoint_id AS endpointId, status, attempts,
                next_attempt_at AS nextAttemptAt, last_status AS lastStatus, last_error AS lastError
         FROM deliveries WHERE status = ? ORDER BY id LIMIT ?`,
      )
      .all(status, limit)
      .map((row) => ({ ...row }) as unknown as Delivery);
  }

  counts(): Record<DeliveryStatus, number> {
    const counts = { pending: 0, sending: 0, delivered: 0, failed: 0 };
    for (const row of this.#db.prepare('SELECT status, COUNT(*) AS n FROM deliveries GROUP BY status').all()) {
      counts[row.status as DeliveryStatus] = row.n as number;
    }
    return counts;
  }

  close(): void {
    this.#db.close();
  }

  #finish(claim: Claimed, status: DeliveryStatus, next: number, code: number | null, error: string | null): boolean {
    const result = this.#db
      .prepare(
        `UPDATE deliveries SET status = ?, next_attempt_at = ?, last_status = ?, last_error = ?
         WHERE id = ? AND status = 'sending' AND attempts = ?`,
      )
      .run(status, next, code, error, claim.id, claim.attempt);
    return result.changes === 1;
  }

  #transaction<T>(work: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }
}
