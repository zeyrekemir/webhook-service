# Webhook Service

A service that reports events reliably to other systems, for example "order paid" to accounting and the warehouse. That sounds simple until the receiver does not answer or your own server crashes. This service keeps trying until every message has arrived.

![Webhook Service at a glance](bilder/ueberblick.png)

Written in TypeScript with the built-in tools of Node.js 24. No external library is needed at runtime.

## Try it

```
npm install
npm run demo
```

The demo sends 1,000 events to a receiver that rejects 40% of all requests:

```
Events accepted:    1000
Events arrived:     1000
Requests needed:    1680
Time:               5.7 s
```

## Structure

```mermaid
sequenceDiagram
  participant A as Your application
  participant D as Webhook Service
  participant E as Receiver
  A->>D: POST /events
  Note over D: Save event and deliveries<br/>in one transaction
  D-->>A: 202 accepted
  D->>E: Message with signature
  E-->>D: 503
  Note over D: wait, longer each time
  D->>E: same message, same ID
  E-->>D: 200
```

| Request | Purpose |
|---|---|
| `POST /endpoints` | Create a receiver. The response contains the key for the signature. |
| `POST /events` | Report an event. With `Idempotency-Key` it is safe to repeat. |
| `GET /deliveries?status=failed` | View failed deliveries |
| `POST /deliveries/:id/retry` | Try one of them again |

## Decisions

**At least once instead of exactly once.** If the service crashes after the receiver got the message but before that was recorded, the message is sent again. Exactly once cannot be achieved over a network. Every message therefore keeps its ID, so receivers can recognise repeats.

**Jobs with a time limit.** Whoever takes on a delivery gets it only for a few seconds. If the process dies, the time runs out and the delivery is free again. If a late process reports back after all, its result is discarded.

**Waiting time with randomness.** The pauses between attempts double and are spread randomly. Otherwise all waiting messages would hit a receiver that has just recovered at the same moment.

**A slow receiver does not slow down the others.** Only a limited number of requests per receiver run at the same time.

**Protecting the internal network.** Customers choose the target address themselves and could use it to reach internal systems (SSRF). Private addresses are therefore rejected. The check uses the address the connection is actually made to, so the DNS answer cannot change between check and connection.

**Signature.** Every message is signed with HMAC-SHA256 following [Standard Webhooks](https://www.standardwebhooks.com/). The timestamp is signed too, so old messages cannot be reused.

## Tests

47 tests, including one that kills the process four times while messages are on their way. All 200 accepted events must still arrive.

```
npm test
npm run check
npm run lint
```

## Operation

```
docker build -t webhook-zusteller .
docker run -p 8080:8080 -v webhooks:/data -e API_TOKEN=... webhook-zusteller
```

`API_TOKEN` needs at least 32 characters. Further settings are in `src/main.ts`.

## Limits

- The data is stored in SQLite. That is enough for one server. For several, PostgreSQL would be the next step.
- The order of messages is not guaranteed.
- The signature keys are stored in readable form in the database because they are needed for signing.

---

Mehmet Emir Zeyrek. Developed with AI assistance.
