# Factory Floor Traffic & Bay Interlock System

Backend + operator console for a 4-way factory junction (forklifts, trucks, employee vehicles, emergency vehicles).
Node 24 / TypeScript / Express 5 / SQLite (`node:sqlite`) on the backend, React 18 + Vite on the frontend.

```bash
npm install
npm test          # 35 tests: engine scenarios, property-based safety, HTTP + MQTT integration
npm run dev       # API on :4000, console on http://localhost:5173
```

Or with Docker (API + console on :4000, plus a Mosquitto broker on :1883):

```bash
docker compose up --build
# publish telemetry over MQTT to topic factory/<junction_id>/telemetry, e.g.
mosquitto_pub -t factory/A/telemetry -q 1 -m '{"event_id":"m-1","junction_id":"A","direction":"NORTH","type":"VEHICLE_ARRIVED","vehicle_id":"fl-9","vehicle_type":"FORKLIFT","sequence_no":1,"timestamp":"2026-12-07T08:00:00Z"}'
```

Requires **Node ≥ 22.13** (uses the built-in `node:sqlite`; developed on Node 24). On Node 20 the server won't start, so use the Docker route below instead. Node prints a one-line `ExperimentalWarning` for `node:sqlite`; that's expected. No external services.

Environment variables (all optional): `PORT` (4000), `DB_PATH` (`data/interlock.db`), `MQTT_URL` (enables MQTT ingest), `WEB_DIST` (serve the built console from the API).

`api.http` in the repo root has a request for every endpoint (VS Code REST Client / JetBrains HTTP client).

---

## 1. Architecture & Concurrency

```
 telemetry (HTTP or MQTT) / commands / controller acks (HTTP)
                 │
          zod validation  ──► 400 / 422
                 │
   JunctionService.submit(junctionId, input)
                 │   per-junction serial mailbox (promise chain)
                 ▼
   engine.process(state, cfg, input, now)  ← pure, synchronous, no I/O
        returns { state, effects, audit[], outcome }
                 │
   Store.commit()  — one SQLite transaction:
        UPDATE junction ... WHERE version = ?   (optimistic CAS)
        INSERT audit rows (append-only, triggers block UPDATE/DELETE)
        INSERT processed_events / processed_commands (idempotency key)
                 │
   effects executed after commit (SEND_SIGNALS → controller adapter)
                 │
   EventEmitter → SSE stream to the console
```

**Why this shape.** All safety logic lives in one pure function (`server/src/domain/engine.ts`). It has no clock, no timers and no database, so the same code is tested with a fake clock and fuzzed with property tests, and it can't race with itself.

**Concurrency.**
- Every input for a junction goes through one serial mailbox, so two requests never read the same state and both write. Different junctions run independently.
- The engine call and the DB commit are synchronous inside the mailbox turn. Nothing can interleave between "read state" and "write state".
- As a second line of defence, the commit is a compare-and-swap on a `version` column. If a second process ever pointed at the same DB, a stale write fails with `ConcurrencyConflict` instead of silently overwriting.
- **Duplicates:** `event_id` and `command_id` go into `processed_events` / `processed_commands` *in the same transaction* as the state change, so a retried request is either fully applied once or answered as `duplicate`. It can never be half-applied.
- **Out-of-order telemetry:** each vehicle has a per-vehicle `sequence_no`, and anything older than the last seen number is audited as `EVENT_STALE_IGNORED`. A `VEHICLE_CLEARED` leaves a tombstone, so a late `VEHICLE_ARRIVED` for the same vehicle can't resurrect it in the queue.
- The console's **"Concurrent stress test"** button fires 30 arrivals at once. The integration test does the same with 40 events plus duplicate deliveries, and checks exact queue counts.

**Signals are never written directly.** There is no endpoint that sets a lamp. Operators submit *requests* (manual green, return to auto), and the engine decides whether a request is safe and how to get there.

## 2. Scheduling & State Machine

**Stages** (per junction): `GREEN(phase) → YELLOW (5s) → ALL_RED (2s) → GREEN(next phase)`

Phases are groups of non-conflicting directions (default `NS = NORTH+SOUTH`, `EW = EAST+WEST`), configurable per junction.

Safety rules enforced in the engine (`assertSafe` runs after every transition and in the property tests):
- At most one phase is ever non-RED. Conflicting directions are never green together.
- GREEN is entered **only from ALL_RED**, and only once the controller has **confirmed** an actual all-red. Desired state alone is not trusted.
- Yellow and all-red are timed **from the controller's confirmation**, not from when the command was sent, so a slow ACK can't shorten what drivers actually see. (In fail-safe, yellow runs from command time, because moving toward all-red is always the safe direction.)
- Yellow and all-red can't be configured shorter than the spec (5s / 2s).
- Every way out of GREEN goes through YELLOW, including emergency pre-emption and the fail-safe.

**Modes** (derived, highest priority first): `DEGRADED > EMERGENCY > MANUAL > AUTOMATIC`

**Automatic scheduling** scores each phase:

```
score = Wq·queueLength + Wp·maxPriority + Ww·oldestWaitSeconds + (starving ? Ws : 0)
Wq = 1, Wp = 2, Ww = 0.2, Ws = 50, starvation threshold = 60 s
priority: TRUCK 3, FORKLIFT 2, EMPLOYEE_VEHICLE 1   (EMERGENCY pre-empts instead of scoring)
```

- Min green 8s, max green 40s. Between those, the green phase is switched only when another phase beats it by a hysteresis margin of 2, which stops flapping.
- Wait time is measured from max(oldest arrival, end of that phase's last green). The phase currently green is never "starving".
- From all-red, a phase with no demand is never served, so an idle junction rests in all-red. A phase that is already green stays green while nobody is waiting elsewhere, and switches as soon as another phase has demand and min green has passed.

**Emergency.** An `EMERGENCY` arrival pre-empts the current phase. Clearance runs through YELLOW → ALL_RED, then the emergency's phase gets green. Several emergencies are served in arrival order (FIFO). An active manual override is suspended and resumes afterwards if it hasn't expired.

**Manual override.** The first operator to take control holds a lock. A different operator gets `409 MANUAL_LOCKED_BY_OTHER_OPERATOR`, both for a new manual request and for trying to release it with `RETURN_TO_AUTOMATIC`. Only the holder can release it early. (Leaving fail-safe is the exception: any operator may do that, once the controller is healthy.) Duration is clamped to 5–300s (default 60s), and the override expires on its own. The switch to the requested phase still goes through the normal clearance sequence.

**Controller & fail-safe.**
- Each signal change is a command with an id. The controller must ACK within 2.5s.
- On NACK, timeout, OFFLINE or a reported lamp state that doesn't match (MISMATCH), the junction goes to **DEGRADED**: through YELLOW to all-red, and holds there.
- While degraded the engine retries every 3s. Emergencies are logged but not served (`EMERGENCY_BLOCKED_DEGRADED`), because you can't safely give green through a controller you can't trust.
- Leaving DEGRADED needs an explicit `RETURN_TO_AUTOMATIC`, and is accepted only when the controller is online, has nothing pending, and the actual lamps match the desired ones exactly (which must be all-red).
- Liveness: a yellow/all-red stage only advances once its lamps are confirmed. If it is unconfirmed and nothing is in flight, the command is resent every 3s in every mode, so a junction can't sit in an unconfirmed yellow forever.
- A late ACK for a superseded command is ignored (`CONTROLLER_RESPONSE_STALE`).

The console shows **desired** (what we commanded) and **actual** (what the controller confirmed) lamps side by side. An approach whose two lamps disagree is highlighted.

## 3. Crash Recovery

State, audit log and idempotency keys are all in SQLite (WAL mode), written in one transaction per input. So after a crash the DB holds the last fully committed state. A half-applied input can't exist.

On boot, `bootstrap()` loads every junction and feeds it a `RECOVER` input:
- If the junction was GREEN or YELLOW, it starts a **fresh full YELLOW**. We don't know how long the lamps were actually showing, so it doesn't resume a partial timer.
- Otherwise it goes to ALL_RED.
- All *actual* signals are set to `UNKNOWN`, any pending controller command is dropped, and the current desired state is resent. Green is only possible again after the controller confirms all-red.
- `RECOVERED_AFTER_RESTART` is written to the audit log.

Timers are stored as absolute timestamps, not "remaining ms", so nothing depends on in-memory `setTimeout`s surviving.

Covered by an integration test that writes state, throws the service away, and boots a new one on the same DB file.

## 4. Assumptions

- **Telemetry routing:** the spec's event doesn't say which junction or approach it belongs to, so `junction_id` and `direction` are required fields. An unknown junction returns 404, an unknown direction returns 422.
- Queue time (`arrivedAt`) uses **server** time. Device timestamps are stored for audit but not trusted for fairness, because device clocks drift.
- `sequence_no` is per vehicle (per sensor stream), not global.
- One controller per junction. The real controller is behind a `ControllerAdapter` interface, and the repo ships a simulator with switchable behaviours (AUTO_ACK, MANUAL, NACK, OFFLINE, DELAYED_ACK, MISMATCH).
- No authentication. `operator_id` is trusted as sent. A real deployment would put auth in front of it and take the operator from the token.
- The controller-simulator endpoints (`/api/controller/*`) exist for the demo. With a real controller they would not be mounted, because anyone who can call them can fake an ACK.
- Idempotency keys (`event_id`, `command_id`) are treated as globally unique, not per junction. A repeated id returns the *original* outcome (including an original rejection) with `status: duplicate`, without comparing the body. A client that wants to retry a rejected command must send a new `command_id`. Storing a body hash and returning 409 on a mismatched reuse is a next step.
- `timestamp` must be ISO-8601 with an offset (`Z` or `+06:00`). A local time without an offset is ambiguous, so it is rejected.
- Telemetry validation is strict: unknown extra fields are rejected (400), so a misconfigured device fails loudly instead of being half-understood.
- SQLite instead of Postgres. That fits a single instance. The `Store` class is the only DB code, so moving to Postgres (with `SELECT … FOR UPDATE` or keeping the version CAS) is a contained change.

## 5. Implementation Status & Next Steps

**Done**
- Domain engine: stages, modes, scheduler with starvation protection, emergency pre-emption, manual override with lock and expiry, controller handshake with fail-safe, crash recovery
- REST API with zod validation, idempotency, SSE live stream, audit history with filters
- MQTT telemetry ingestion (bonus): optional, enabled with `MQTT_URL`. Subscribes to `factory/+/telemetry` with QoS 1 and goes through the same validation and idempotency path as HTTP, so broker redelivery is harmless. A payload whose `junction_id` doesn't match its topic is rejected.
- Docker image (serves API + built console from one container) and `docker-compose.yml` with Mosquitto
- Multiple junctions with custom phase configs (`POST /api/junctions`)
- Operator console: live junction view (desired vs actual), queues, live phase scores and wait times, traffic controls, a **concurrent stress test** (one click fires a truck, a forklift, an emergency, two conflicting manual overrides and a duplicate delivery at the same instant, then shows how each was arbitrated) plus a 30-arrival load burst, manual override, controller simulator controls, filterable audit log
- Tests: 24 engine scenario tests, a property-based safety test (fast-check, 400 random event sequences checking the invariants at every step), HTTP integration tests (validation, duplicates, concurrent burst, 409 conflict, restart recovery), MQTT ingest tests (redelivery, bad payloads, topic mismatch), and regression tests that a late controller ACK can't shorten all-red and that an unconfirmed yellow after a MISMATCH can't get stuck, and that a restart mid-green doesn't hand the interrupted phase an unfair second green

**A bug the property test found:** an earlier version counted vehicles waiting in the *currently green* phase as starving, so the green phase boosted its own score and could keep itself green for too long. The fix measures wait time from the end of the phase's last green, and never marks the serving phase as starving.

**Not done / next steps** (left out to fit the time box)
- Upgrade zod 3 → 4: `npm audit` flags a zod 3 memory advisory for oversized collections. It's contained here because request bodies are capped at 64 KB (`express.json({ limit: '64kb' })`), but it should be upgraded
- Emergency hold limit: an emergency vehicle whose CLEARED event is lost keeps the junction in EMERGENCY. Next step is a max hold (e.g. 120s) that audits and drops it, plus a TTL for queued vehicles that never clear
- The property test injects ACK, silent and NACK faults; OFFLINE and MISMATCH are covered by scenario tests only
- AuthN/Z and operator roles
- Postgres + multiple instances (would need per-junction leader election or row locks)
- Frontend tests (only manually tested in the browser; all logic tests are on the backend)
- Metrics (queue length and time-in-degraded as Prometheus gauges)

## 6. AI / Tool Usage

I built this with an AI coding assistant (Claude) as a pair programmer, and it wrote a large share of the code. My part:
- working through the spec and the safety requirements
- choosing the architecture: the pure engine, the per-junction mailbox, idempotency in the same transaction, desired vs actual signals, the recovery rules
- running and checking everything against the tests

The property-based safety test is what I rely on to know the behaviour is correct, not the fact that code was generated. It caught a real starvation-scoring bug, which was then fixed (see above).
