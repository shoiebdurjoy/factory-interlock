import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { ZodError } from 'zod';
import type { SimulatedController } from '../app/controller.js';
import { ConflictError, InvalidConfigError, JunctionService, NotFoundError } from '../app/junctionService.js';
import type { Outcome } from '../domain/types.js';
import { commandSchema, controllerAckSchema, controllerBehaviorSchema, createJunctionSchema, historyQuerySchema, telemetrySchema, toTelemetryInput } from './schemas.js';

export function createApp(service: JunctionService, controller: SimulatedController, opts: { webDist?: string } = {}) {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '64kb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, junctions: service.list().length, time: Date.now() });
  });

  // ---- junctions ----
  app.get('/api/junctions', (_req, res) => {
    res.json(service.list());
  });

  app.post('/api/junctions', (req, res) => {
    const body = createJunctionSchema.parse(req.body);
    res.status(201).json(service.createJunction(body));
  });

  app.get('/api/junctions/:id', (req, res) => {
    res.json(service.snapshot(req.params.id));
  });

  // Server-Sent Events: a full snapshot on connect and on every state change.
  app.get('/api/junctions/:id/stream', (req, res) => {
    const id = req.params.id;
    const first = service.snapshot(id); // 404s before we switch to streaming
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const send = () => res.write(`event: snapshot\ndata: ${JSON.stringify(service.snapshot(id))}\n\n`);
    res.write(`event: snapshot\ndata: ${JSON.stringify(first)}\n\n`);
    let pending: NodeJS.Timeout | null = null;
    const onChange = (changed: string) => {
      if (changed !== id || pending) return;
      // coalesce bursts (e.g. stress test) into one frame per 50ms
      pending = setTimeout(() => {
        pending = null;
        send();
      }, 50);
    };
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
    // wait times and phase scores are derived from the clock, so refresh them even when no event changes state
    const refresh = setInterval(send, 1_000);
    service.on('change', onChange);
    req.on('close', () => {
      clearInterval(heartbeat);
      clearInterval(refresh);
      if (pending) clearTimeout(pending);
      service.off('change', onChange);
    });
  });

  app.get('/api/junctions/:id/history', (req, res) => {
    const q = historyQuerySchema.parse(req.query);
    const rows = service.history(req.params.id, {
      type: q.type?.split(',').map((t) => t.trim()).filter(Boolean),
      direction: q.direction?.toUpperCase(),
      mode: q.mode,
      since: q.since,
      until: q.until,
      beforeId: q.before_id,
      limit: q.limit,
    });
    res.json({ items: rows, next_before_id: rows.length ? rows[rows.length - 1].id : null });
  });

  // ---- operator commands (intents only, never raw signal states) ----
  app.post('/api/junctions/:id/commands', async (req, res) => {
    const c = commandSchema.parse(req.body);
    const command =
      c.type === 'MANUAL_GREEN_REQUEST'
        ? { type: c.type, commandId: c.command_id, operatorId: c.operator_id, phaseId: c.phase_id, direction: c.direction, durationS: c.duration_s }
        : { type: c.type, commandId: c.command_id, operatorId: c.operator_id };
    const r = await service.submit(req.params.id, { kind: 'COMMAND', command }, { kind: 'command', key: c.command_id });
    reply(res, r.outcome, r.duplicate);
  });

  // ---- telemetry ----
  app.post('/api/telemetry/events', async (req, res) => {
    const e = telemetrySchema.parse(req.body);
    const r = await service.submit(e.junction_id, toTelemetryInput(e), { kind: 'event', key: e.event_id });
    reply(res, r.outcome, r.duplicate);
  });

  // ---- controller simulation ----
  app.post('/api/controller/ack', (req, res) => {
    const b = controllerAckSchema.parse(req.body);
    if (!service.has(b.junction_id)) throw new NotFoundError(`Junction ${b.junction_id} not found`);
    const commandId = b.command_id ?? service.pendingCommandId(b.junction_id);
    if (!commandId && b.response !== 'OFFLINE') {
      res.status(409).json({ error: 'NO_PENDING_COMMAND', message: 'There is no outstanding controller command to respond to' });
      return;
    }
    const result = b.response === 'DELAYED_ACK' ? 'ACK' : b.response;
    const delay = b.response === 'DELAYED_ACK' ? (b.delay_ms ?? 4_000) : (b.delay_ms ?? 0);
    controller.respondManually(b.junction_id, { commandId, result }, delay);
    res.status(202).json({ status: 'queued', command_id: commandId, response: b.response, delay_ms: delay });
  });

  app.get('/api/controller/:junctionId', (req, res) => {
    if (!service.has(req.params.junctionId)) throw new NotFoundError(`Junction ${req.params.junctionId} not found`);
    res.json(controller.getSettings(req.params.junctionId));
  });

  app.put('/api/controller/behavior', (req, res) => {
    const b = controllerBehaviorSchema.parse(req.body);
    if (!service.has(b.junction_id)) throw new NotFoundError(`Junction ${b.junction_id} not found`);
    res.json(controller.setBehavior(b.junction_id, { behavior: b.behavior, latencyMs: b.latency_ms, delayMs: b.delay_ms }));
  });

  // serve the built console from the same origin (used by the Docker image)
  if (opts.webDist) {
    const dist = opts.webDist;
    app.use(express.static(dist));
    app.get(/^(?!\/api\/).*/, (_req, res) => res.sendFile('index.html', { root: dist }));
  }

  app.use((_req, res) => {
    res.status(404).json({ error: 'NOT_FOUND' });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ZodError) {
      res.status(400).json({ error: 'VALIDATION_FAILED', issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
    } else if (err instanceof NotFoundError) {
      res.status(404).json({ error: 'NOT_FOUND', message: err.message });
    } else if (err instanceof ConflictError) {
      res.status(409).json({ error: 'CONFLICT', message: err.message });
    } else if (err instanceof SyntaxError) {
      res.status(400).json({ error: 'MALFORMED_JSON' });
    } else if (err instanceof InvalidConfigError) {
      res.status(400).json({ error: 'INVALID_CONFIG', message: err.message });
    } else {
      console.error(err);
      res.status(500).json({ error: 'INTERNAL' });
    }
  });

  return app;
}

function reply(res: Response, outcome: Outcome, duplicate: boolean) {
  if (duplicate) {
    res.status(200).json({ status: 'duplicate', original: outcome });
    return;
  }
  const body = { status: outcome.status.toLowerCase(), code: outcome.code, message: outcome.message };
  if (outcome.status === 'ACCEPTED') res.status(202).json(body);
  else if (outcome.status === 'IGNORED') res.status(200).json(body);
  else res.status(outcome.code === 'UNKNOWN_DIRECTION' || outcome.code === 'UNKNOWN_PHASE' ? 422 : 409).json(body);
}
