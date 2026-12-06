# Factory Floor Traffic & Bay Interlock System

Backend and operator console for a 4-way junction on a factory floor (forklifts, trucks, employee vehicles, emergency vehicles).

Backend: Node 24, TypeScript, Express 5, SQLite (`node:sqlite`). Frontend: React 18 + Vite.

## Running it

```bash
npm install
npm test          # 36 tests
npm run dev       # API on :4000, console on http://localhost:5173
```

You need Node 22.13 or newer, because the server uses the built-in `node:sqlite`. (I developed on Node 24.) On Node 20 the server won't start, so use Docker instead. Node prints an `ExperimentalWarning` for `node:sqlite` on startup; you can ignore it. There are no external services to set up.

With Docker, this starts the API and console on :4000 and a Mosquitto broker on :1883:

```bash
docker compose up --build

# send a vehicle over MQTT (topic: factory/<junction_id>/telemetry)
mosquitto_pub -t factory/A/telemetry -q 1 -m '{"event_id":"m-1","junction_id":"A","direction":"NORTH","type":"VEHICLE_ARRIVED","vehicle_id":"fl-9","vehicle_type":"FORKLIFT","sequence_no":1,"timestamp":"2026-12-07T08:00:00Z"}'
```

There's a `render.yaml` for deploying the Docker image to Render. On the free plan the SQLite file is not persistent, so a redeploy starts with a fresh junction.

Optional env vars: `PORT` (default 4000), `DB_PATH` (default `data/interlock.db`), `MQTT_URL` (turns on MQTT ingest), `WEB_DIST` (serve the built console from the API).

`api.http` has a sample request for every endpoint. It works with the VS Code REST Client or the JetBrains HTTP client.

---

## 1. Architecture & Concurrency

```
 telemetry (HTTP or MQTT), commands, controller acks
                 │
          zod validation  ──► 400 / 422
                 │
   JunctionService.submit(junctionId, input)
                 │   one serial queue per junction (promise chain)
                 ▼
   engine.process(state, cfg, input, now)   pure function, no I/O
        returns { state, effects, audit[], outcome }
                 │
   Store.commit(), one SQLite transaction:
        UPDATE junction ... WHERE version = ?
        INSERT audit rows (append-only, enforced by triggers)
        INSERT processed_events / processed_commands
                 │
   after commit: send signals to the controller
                 │
   SSE push to the console
```

All the safety logic is in one pure function, `server/src/domain/engine.ts`. It doesn't read the clock, set timers or touch the database. That makes it easy to test with a fake clock, to fuzz with property tests, and it can't race with itself.

How concurrent requests are handled:
- Each junction has its own serial queue. Two requests for the same junction never read the same state and then both write. Different junctions don't block each other.
- The engine call and the DB commit happen in the same synchronous step, so nothing can sneak in between reading and writing the state.
- The commit also checks a `version` column (compare-and-swap). If a second process ever used the same DB file, a stale write would fail instead of overwriting.
- Duplicates: `event_id` / `command_id` are saved in the same transaction as the state change. A retried request is either applied exactly once or answered with `duplicate`, never half-applied.
- Out-of-order events: `sequence_no` is tracked per vehicle, and anything older than what we've already seen is ignored and logged (`EVENT_STALE_IGNORED`). After a `VEHICLE_CLEARED`, a late `VEHICLE_ARRIVED` for the same vehicle can't put it back in the queue.
- The console's "Concurrent stress test" button sends a truck, a forklift, an emergency, two conflicting manual overrides and a duplicate event all at the same moment, then shows how each one was handled. The integration tests do something similar with 40 events plus duplicates, and check the exact queue counts.

There is no endpoint that sets a lamp directly. Operators can only send requests (manual green, return to automatic), and the engine decides whether a request is safe and how to get there.

## 2. Scheduling & State Machine

Stages: `GREEN(phase) → YELLOW (5s) → ALL_RED (2s) → GREEN(next phase)`

A phase is a group of directions that don't conflict. The default is `NS` (north + south) and `EW` (east + west). You can define your own phases per junction.

Safety rules. `assertSafe` checks these after every transition, and the property test checks them over random event sequences:
- At most one phase is ever not red.
- GREEN can only be entered from ALL_RED, and only after the controller has confirmed the lamps are actually all red. What we asked for isn't enough.
- Yellow and all-red are timed from when the controller confirms them, not from when we sent the command. A slow ACK can't shorten what drivers actually see. The one exception is fail-safe: there, yellow runs from command time, because heading to all-red is always the safe direction.
- Yellow and all-red can't be configured below 5s / 2s.
- Leaving GREEN always goes through YELLOW, including for an emergency and for fail-safe.

Modes, highest priority first: `DEGRADED > EMERGENCY > MANUAL > AUTOMATIC`

In automatic mode each phase gets a score:

```
score = 1·queueLength + 2·maxPriority + 0.2·oldestWaitSeconds + (50 if waiting > 60s)
priority: TRUCK 3, FORKLIFT 2, EMPLOYEE_VEHICLE 1   (EMERGENCY pre-empts instead)
```

- Green lasts at least 8s and at most 40s. In between, it only switches if another phase scores more than 2 points higher, so it doesn't flap back and forth.
- Wait time counts from whichever is later: the oldest vehicle's arrival, or the end of that phase's last green. The phase that's currently green never counts as starving.
- From all-red, a phase with no vehicles is never given green, so an idle junction sits in all-red. A phase that's already green stays green while no one else is waiting.

Emergency: an `EMERGENCY` arrival takes over. The current phase goes through yellow and all-red, then the emergency's phase gets green. Several emergencies are served in the order they arrived. A manual override that was active pauses, and comes back afterwards if it hasn't expired. If an emergency vehicle's CLEARED event never arrives, it is dropped after 120s (`EMERGENCY_HOLD_EXPIRED` in the audit log), so one lost event can't hold the junction forever.

Manual override:
- The first operator to take control holds a lock. Anyone else gets `409 MANUAL_LOCKED_BY_OTHER_OPERATOR`, whether they request a different phase or try to cancel it with `RETURN_TO_AUTOMATIC`.
- Only the holder can end it early. Leaving fail-safe is the exception: any operator can do that once the controller is healthy.
- Duration is 5–300s (default 60s), and it expires by itself.
- Switching to the requested phase still goes through yellow and all-red.

Controller and fail-safe:
- Every signal change is a command with an id, and the controller has 2.5s to ACK it.
- NACK, timeout, OFFLINE, or a lamp state that doesn't match (MISMATCH) puts the junction into DEGRADED. It goes through yellow to all-red and stays there.
- While degraded it resends every 3s. Emergencies are logged but not served (`EMERGENCY_BLOCKED_DEGRADED`), because we can't safely give green through a controller we don't trust.
- To leave DEGRADED someone has to send `RETURN_TO_AUTOMATIC`. It's only accepted when the controller is online, nothing is pending, and the actual lamps exactly match what we want, which is all red.
- A yellow or all-red that hasn't been confirmed, with nothing in flight, resends its command every 3s, so it can't get stuck waiting.
- A late ACK for an old command is ignored (`CONTROLLER_RESPONSE_STALE`).

The console shows the desired lamp (what we commanded) next to the actual lamp (what the controller confirmed). If they differ, that approach is highlighted.

## 3. Crash Recovery

State, the audit log and the idempotency keys all live in SQLite (WAL mode). Each input is written in a single transaction, so after a crash the DB holds the last fully committed state, never a half-applied one.

On startup every junction gets a `RECOVER` input:
- If it was GREEN or YELLOW, it starts a fresh full yellow. We can't know how long the lamps were really on, so we don't trust a partly-run timer.
- Otherwise it goes to ALL_RED.
- Actual signals become `UNKNOWN`, any pending command is dropped, and the current state is sent again. Green is only possible after the controller confirms all-red.
- If it was in the middle of a green, that green is recorded as ended. Otherwise that phase would look like the longest-waiting one and get green again.
- `RECOVERED_AFTER_RESTART` is written to the audit log.

Timers are stored as absolute timestamps, not "ms remaining", so nothing relies on in-memory `setTimeout`s.

An integration test writes some state, throws the service away and boots a new one on the same DB file.

## 4. Assumptions

- The event format in the spec doesn't say which junction or approach an event belongs to, so I added `junction_id` and `direction` as required fields. Unknown junction → 404, unknown direction → 422.
- Queue order uses server time. The device timestamp is kept in the audit log, but not used for fairness, since device clocks drift.
- `sequence_no` is per vehicle, not global.
- One controller per junction. The real controller would plug in behind the `ControllerAdapter` interface. The repo includes a simulator with switchable behaviours (AUTO_ACK, MANUAL, NACK, OFFLINE, DELAYED_ACK, MISMATCH).
- No authentication. `operator_id` is trusted as sent. In a real deployment it would come from a login token.
- The simulator endpoints (`/api/controller/*`) are for the demo. They wouldn't be mounted next to a real controller, because anyone who can call them can fake an ACK.
- `event_id` and `command_id` are treated as unique across all junctions. Sending the same id again returns the original result (even if that was a rejection) as `duplicate`, without comparing the body. To retry a rejected command, use a new `command_id`.
- `timestamp` has to include a timezone (`Z` or `+06:00`). A time without one is ambiguous, so it's rejected.
- Telemetry with unknown extra fields gets a 400. A misconfigured device should fail loudly.
- SQLite rather than Postgres, which is enough for one instance. All DB code is in `Store`, so moving to Postgres would be a contained change.

## 5. Implementation Status & Next Steps

Done:
- Engine: stages, modes, scheduling with starvation protection, emergency pre-emption, manual override with lock and expiry, controller handshake with fail-safe, crash recovery
- REST API with validation, idempotency, a live SSE stream, and audit history with filters
- MQTT ingest (the bonus). Off unless `MQTT_URL` is set. It subscribes to `factory/+/telemetry` (QoS 1) and uses the same validation and duplicate handling as HTTP, so broker redelivery is harmless. A message whose `junction_id` doesn't match its topic is rejected.
- Docker image (API and console in one container) and `docker-compose.yml` with Mosquitto
- Multiple junctions with their own phase layouts (`POST /api/junctions`)
- Operator console: live junction view with desired vs actual lamps, queues, live scores and wait times, traffic buttons, the stress test plus a 30-vehicle load burst, manual override, controller simulator, filterable audit log
- Tests (36):
  - 25 engine scenario tests
  - a property test (fast-check, 400 random event sequences, invariants checked after every step)
  - 7 HTTP integration tests
  - 3 MQTT tests

Bugs found along the way, each with a test now:
- The property test showed the green phase could count its own waiting vehicles as starving and keep boosting itself. Wait time now starts at the end of the phase's last green, and the serving phase is never starving.
- Yellow/all-red were timed from when the command was sent, so a late ACK could shorten the real all-red. They're now timed from the confirmation.
- A MISMATCH during yellow, followed quickly by a return to automatic, could leave the junction in an unconfirmed yellow with nothing resending. Leaving fail-safe now requires the lamps to match exactly, and unconfirmed stages resend.
- After a restart in the middle of a green, the interrupted phase could win the next green unfairly.

Not done (left out to fit the time box):
- A TTL for ordinary vehicles whose CLEARED event never arrives (they stay queued; emergencies already have a limit, see above).
- `npm audit` reports a zod 3 advisory about oversized collections. Request bodies are capped at 64 KB, so it's contained, but zod should be upgraded to v4.
- The property test injects ACK, silent and NACK faults. OFFLINE and MISMATCH are only covered by scenario tests.
- Auth and operator roles
- Postgres and multiple instances (would need one leader per junction, or row locks)
- Frontend tests (I only tested the UI by hand; the logic is all tested on the backend)
- Metrics, e.g. queue length and time spent degraded

## 6. AI / Tool Usage

I used Claude as a coding assistant throughout. I worked from the spec and the safety requirements, reviewed the code, ran the tests, and had it reviewed several times. Each review found real bugs: the late-ACK timing, the stuck yellow after a MISMATCH, and the unfair green after a restart. I fixed them, and each one now has a test. I can walk through any part of the code and explain why it works the way it does.
