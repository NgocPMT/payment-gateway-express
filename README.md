# Payment gateway Express

Payment backends break when clients retry timed-out requests, submit parallel checkouts for the same order, receive duplicate webhooks, or hit out-of-order status updates. This Express and TypeScript backend solves those problems with database-backed idempotency, Redis and PostgreSQL concurrency controls, transactional PayOS webhook handling, and stateful property-based testing.

## Problems solved and practices applied

### Idempotency and external API safety

Network timeouts and double clicks cause duplicate orders or duplicate payment links. State-changing endpoints require an `Idempotency-Key` header and track request state in PostgreSQL:

- **Payload verification.** The server hashes a normalized JSON body with SHA-256 and rejects key reuse with a different payload using HTTP 422.
- **In-flight protection.** Concurrent retries with the same active key receive HTTP 409 during a 60-second lease, while completed responses are cached and replayed for 24 hours.
- **Expired key takeover.** When a key lease or cache window expires, a single atomic upsert reclaims the row without a separate delete-then-insert race.
- **Two-phase external calls.** PayOS requests run outside database transactions so slow network calls never hold row locks. If saving the payment fails after PayOS creates a link, the server cancels the PayOS link and clears the in-flight key.

### Concurrency and deadlock prevention

Parallel requests for the same order can race between reading order state and writing a new payment:

- **Per-order distributed lock.** A short-lived Redis lock serializes payment creation for each order before calling PayOS.
- **Database uniqueness and lock order.** PostgreSQL enforces at most one `PENDING` payment per order at the schema level, and multi-table updates always lock the order row before the payment row to prevent deadlocks.

### Webhook verification and late recovery

Webhooks arrive untrusted, duplicated, out of order, or after a payment has already expired:

- **Signature verification.** Every PayOS webhook is verified using a constant-time HMAC-SHA256 check, returning HTTP 401 when invalid.
- **Amount validation.** Paid webhooks whose amount differs from the stored payment roll back with HTTP 400.
- **Deduplication and rollback.** Each delivery is recorded once per `(order_code, reference)` pair so retries return safely without double-settling. Test pings and unknown order codes roll back cleanly without polluting the event log.
- **Late payment recovery.** If a valid `PAID` webhook arrives after a payment expired or was cancelled, the service marks the payment `PAID` and settles the parent order if it is still `PENDING`.

### Redis-backed mock PayOS mode

Local development and tests run against a Redis-backed mock PayOS client when `PAYOS_MOCK_MODE=true`. Because gateway state lives in Redis rather than process memory, the running API server and external test runners share consistent payment link state without live PayOS credentials.

### Testing, property-based testing, and fuzzing

- **Unit tests.** Verify services, controllers, middleware, and repositories in isolation with Vitest.
- **Property-based tests.** Use `fast-check` to verify canonical request hashing across key permutations, HMAC signature round-trips and tamper detection, schema safety against arbitrary JSON and integer overflows, and pagination math.
- **Integration edge-case tests.** Run against live PostgreSQL and Redis to test ownership enforcement, expired idempotency key takeover, client disconnects mid-request, and deterministic pagination tie-breaking.
- **Concurrency tests.** Race parallel payment requests, duplicate webhooks, `PAID` webhooks against cancellations, and `PAID` webhooks against manual status syncs.
- **Live stateful fuzzing.** Send malformed JSON, wrong content types, forged signatures, and random sequences of create, cancel, sync, and webhook actions against the live HTTP server, checking PostgreSQL invariants after every step.

## Tech stack

- **Runtime:** Node.js (ESM), TypeScript, `tsx`
- **Framework:** Express 5
- **Payment provider:** PayOS (`@payos/node`) with Redis-backed mock mode
- **Database:** PostgreSQL 17 with Drizzle ORM and UUIDv7 keys
- **Cache and rate limiting:** Redis 7 and `express-rate-limit`
- **Auth:** Stateless JWT access and refresh tokens with `bcryptjs`
- **Validation and docs:** Zod, OpenAPI 3, and Swagger UI
- **Testing and linting:** Vitest, `fast-check`, and ESLint

## Architecture

Each domain in `src/modules/` follows the 6-layer structure defined in [`AGENTS.md`](./AGENTS.md):

- `auth`: Account registration, login, token refresh, and logout.
- `users`: User profile retrieval and role state.
- `orders`: Order creation, ownership checks, and listing.
- `payments`: Payment link creation, sync, cancellation, and listing.
- `webhooks`: PayOS webhook verification and order settlement.
- `health`: Health check endpoint.

## Quickstart

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment

```bash
cp .env.example .env
```

Key settings in `.env.example`:
- `DATABASE_URL`: PostgreSQL connection string (`postgresql://postgres:postgres@127.0.0.1:5432/payment_gateway`).
- `REDIS_URL`: Redis connection string (`redis://127.0.0.1:6379`).
- `PAYOS_MOCK_MODE`: Set to `true` for local mock mode, or provide `PAYOS_CLIENT_ID`, `PAYOS_API_KEY`, `PAYOS_CHECKSUM_KEY`, `PAYOS_RETURN_URL`, and `PAYOS_CANCEL_URL` for live PayOS.

### 3. Start PostgreSQL and Redis

```bash
docker compose up -d
```

### 4. Push the database schema

```bash
npm run db:push
```

### 5. Start the server

```bash
npm run dev
```

- API base: `http://localhost:3000/api/v1`
- Swagger UI: `http://localhost:3000/docs`
- OpenAPI spec: `http://localhost:3000/openapi.json`
- Health check: `http://localhost:3000/health`

## Scripts

| Command | Description |
|---|---|
| `npm run dev` | Start the development server with `tsx` |
| `npm run build` | Compile TypeScript into `dist/` |
| `npm start` | Run the compiled server from `dist/server.js` |
| `npm run lint` | Run ESLint |
| `npm run typecheck` | Run TypeScript typechecking |
| `npm test` | Run unit and property-based tests |
| `npm run test:integration` | Run integration, concurrency, and fuzz tests |
| `npm run test:all` | Run all tests |
| `npm run db:generate` | Generate Drizzle SQL migrations |
| `npm run db:migrate` | Apply pending SQL migrations |
| `npm run db:push` | Push schema directly to PostgreSQL |
| `npm run db:studio` | Open Drizzle Studio |
| `npm run generate:client` | Generate a TypeScript client from OpenAPI |

## License

MIT
