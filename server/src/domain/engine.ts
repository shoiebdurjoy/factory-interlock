// Junction state machine. process(state, config, input, now) -> { state, effects, audit, outcome }
//
// Pure: no I/O, no timers, no Date.now(). Time is passed in, so tests can use a fake clock.
// The service calls it for every event, command, controller response, and a periodic TICK.
// Every signal change goes through assertSafe(), and GREEN is only entered from an ALL_RED
// that the controller has confirmed.
import { allDirections, phaseOfDirection } from './config.js';
import { decideWhileGreen, pickFromAllRed } from './scheduler.js';
import {
  SafetyViolation,
  type ActualSignals,
  type AuditDraft,
  type ControllerResponse,
  type Effect,
  type EngineInput,
  type EngineResult,
  type JunctionConfig,
  type JunctionState,
  type Mode,
  type OperatorCommand,
  type Outcome,
  type Signals,
  type Stage,
  type TelemetryEvent,
} from './types.js';

const ACCEPTED: Outcome = { status: 'ACCEPTED' };
const VEHICLE_RECORD_TTL_MS = 60 * 60 * 1000;

class Ctx {
  audit: AuditDraft[] = [];
  effects: Effect[] = [];
  forceResend = false;
  constructor(
    public s: JunctionState,
    public cfg: JunctionConfig,
    public now: number,
  ) {}
  log(type: string, details: Record<string, unknown> = {}, direction: string | null = null) {
    this.audit.push({ ts: this.now, type, direction, mode: this.s.mode, details });
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function createInitialState(cfg: JunctionConfig, now: number): EngineResult {
  const dirs = allDirections(cfg);
  const red = Object.fromEntries(dirs.map((d) => [d, 'RED'])) as Signals;
  const state: JunctionState = {
    mode: 'AUTOMATIC',
    stage: 'ALL_RED',
    activePhase: null,
    nextPhase: null,
    stageStartedAt: now,
    stageConfirmedAt: null,
    greenStartedAt: now,
    createdAt: now,
    lastGreenEndedAt: {},
    queues: Object.fromEntries(dirs.map((d) => [d, []])),
    vehicles: {},
    desiredSignals: red,
    actualSignals: Object.fromEntries(dirs.map((d) => [d, 'UNKNOWN'])) as ActualSignals,
    controller: { status: 'UNKNOWN', pending: null, commandSeq: 0, lastSentAt: 0, lastResponseAt: null },
    manual: null,
    emergency: null,
    degradedReason: null,
  };
  const ctx = new Ctx(state, cfg, now);
  ctx.log('JUNCTION_CREATED', { phases: cfg.phases });
  issueCommand(ctx); // put the physical controller into a known ALL_RED state first
  return { state: ctx.s, effects: ctx.effects, audit: ctx.audit, outcome: ACCEPTED };
}

export function process(state: JunctionState, cfg: JunctionConfig, input: EngineInput, now: number): EngineResult {
  const ctx = new Ctx(structuredClone(state), cfg, now);
  let outcome: Outcome = ACCEPTED;
  switch (input.kind) {
    case 'TELEMETRY':
      outcome = onTelemetry(ctx, input.event);
      break;
    case 'COMMAND':
      outcome = onCommand(ctx, input.command);
      break;
    case 'CONTROLLER_RESPONSE':
      outcome = onControllerResponse(ctx, input.response);
      break;
    case 'RECOVER':
      onRecover(ctx);
      break;
    case 'TICK':
      pruneVehicleRecords(ctx);
      break;
  }
  advance(ctx);
  return { state: ctx.s, effects: ctx.effects, audit: ctx.audit, outcome };
}

/** Pure helper used by the engine *and* by tests: what the lamps should show for a stage. */
export function computeDesired(s: Pick<JunctionState, 'stage' | 'activePhase'>, cfg: JunctionConfig): Signals {
  const out: Signals = Object.fromEntries(allDirections(cfg).map((d) => [d, 'RED']));
  if (s.activePhase && s.stage !== 'ALL_RED') {
    const phase = cfg.phases.find((p) => p.id === s.activePhase);
    const color = s.stage === 'GREEN' ? 'GREEN' : 'YELLOW';
    for (const d of phase?.directions ?? []) out[d] = color;
  }
  return out;
}

/** Invariant 1: at most one phase may show anything other than RED (so conflicting GREENs are impossible). */
export function assertSafe(signals: Signals, cfg: JunctionConfig): void {
  const lit = cfg.phases.filter((p) => p.directions.some((d) => signals[d] !== 'RED'));
  if (lit.length > 1) {
    throw new SafetyViolation(`conflicting phases lit: ${lit.map((p) => p.id).join(' + ')}`);
  }
}

export function isAllRed(signals: Record<string, string>): boolean {
  return Object.values(signals).every((c) => c === 'RED');
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

function onTelemetry(ctx: Ctx, ev: TelemetryEvent): Outcome {
  const { s, cfg } = ctx;
  if (!phaseOfDirection(cfg, ev.direction)) {
    return { status: 'REJECTED', code: 'UNKNOWN_DIRECTION', message: `Direction ${ev.direction} is not configured on ${cfg.id}` };
  }
  const prev = s.vehicles[ev.vehicleId];
  // Out-of-order protection: sequence numbers are per vehicle; anything not newer is stale.
  if (prev && ev.sequenceNo <= prev.seq) {
    ctx.log('EVENT_STALE_IGNORED', { eventId: ev.eventId, vehicleId: ev.vehicleId, type: ev.type, sequenceNo: ev.sequenceNo, latestSeq: prev.seq }, ev.direction);
    return { status: 'IGNORED', code: 'STALE_SEQUENCE', message: `sequence_no ${ev.sequenceNo} <= latest ${prev.seq} for ${ev.vehicleId}` };
  }

  if (ev.type === 'VEHICLE_ARRIVED') {
    if (prev?.status === 'ARRIVED') removeFromQueues(s, ev.vehicleId); // re-arrival (e.g. moved lanes): never double count
    s.queues[ev.direction].push({
      vehicleId: ev.vehicleId,
      vehicleType: ev.vehicleType,
      eventId: ev.eventId,
      arrivedAt: ctx.now,
      eventTimestamp: ev.timestamp,
    });
    s.vehicles[ev.vehicleId] = { seq: ev.sequenceNo, status: 'ARRIVED', direction: ev.direction, updatedAt: ctx.now };
    ctx.log('VEHICLE_ARRIVED', { eventId: ev.eventId, vehicleId: ev.vehicleId, vehicleType: ev.vehicleType, sequenceNo: ev.sequenceNo, queue: s.queues[ev.direction].length }, ev.direction);
    if (ev.vehicleType === 'EMERGENCY' && s.degradedReason) {
      // Fail-safe beats emergency: we cannot give a GREEN we cannot verify. Junction stays ALL_RED.
      ctx.log('EMERGENCY_BLOCKED_DEGRADED', { vehicleId: ev.vehicleId, reason: s.degradedReason }, ev.direction);
    }
  } else {
    const removedFrom = removeFromQueues(s, ev.vehicleId);
    // Record a tombstone even if it was never queued: a late ARRIVED with a lower sequence is then ignored,
    // so a queue can never go negative and never holds a phantom vehicle.
    s.vehicles[ev.vehicleId] = { seq: ev.sequenceNo, status: 'CLEARED', direction: ev.direction, updatedAt: ctx.now };
    ctx.log(removedFrom ? 'VEHICLE_CLEARED' : 'VEHICLE_CLEARED_NOT_QUEUED', { eventId: ev.eventId, vehicleId: ev.vehicleId, vehicleType: ev.vehicleType, sequenceNo: ev.sequenceNo }, removedFrom ?? ev.direction);
  }
  return ACCEPTED;
}

function onCommand(ctx: Ctx, c: OperatorCommand): Outcome {
  const { s, cfg, now } = ctx;
  if (c.type === 'MANUAL_GREEN_REQUEST') {
    resolveMode(ctx);
    if (s.mode === 'DEGRADED') return reject(ctx, c, 'JUNCTION_DEGRADED', 'Junction is in fail-safe; resolve the controller fault and RETURN_TO_AUTOMATIC first');
    if (s.mode === 'EMERGENCY') return reject(ctx, c, 'EMERGENCY_ACTIVE', 'Emergency pre-emption has priority over manual override');
    const phaseId = c.phaseId ?? (c.direction ? phaseOfDirection(cfg, c.direction) : null);
    if (!phaseId || !cfg.phases.some((p) => p.id === phaseId)) return reject(ctx, c, 'UNKNOWN_PHASE', 'phase_id or direction does not match this junction');
    if (s.manual && s.manual.operatorId !== c.operatorId && now < s.manual.expiresAt) {
      return reject(ctx, c, 'MANUAL_LOCKED_BY_OTHER_OPERATOR', `Manual override is held by ${s.manual.operatorId} until it expires or they release it`);
    }
    const requested = c.durationS ? c.durationS * 1000 : cfg.timing.manualDefaultMs;
    const durationMs = Math.min(Math.max(requested, 5_000), cfg.timing.manualMaxMs);
    s.manual = { phaseId, operatorId: c.operatorId, commandId: c.commandId, startedAt: now, expiresAt: now + durationMs };
    ctx.log('MANUAL_OVERRIDE_ACCEPTED', { commandId: c.commandId, operatorId: c.operatorId, phaseId, durationMs });
    return ACCEPTED;
  }

  // RETURN_TO_AUTOMATIC
  if (!s.degradedReason && s.manual && s.manual.operatorId !== c.operatorId && now < s.manual.expiresAt) {
    return reject(ctx, c, 'MANUAL_LOCKED_BY_OTHER_OPERATOR', `Only ${s.manual.operatorId} can release this manual override before it expires`);
  }
  if (s.degradedReason) {
    // the lamps must physically show exactly what we want (and that must be all-red), not just "all red"
    const healthy = s.controller.status === 'ONLINE' && !s.controller.pending && isAllRed(s.actualSignals) && signalsEqual(s.actualSignals, s.desiredSignals);
    if (!healthy) {
      return reject(ctx, c, 'CONTROLLER_NOT_HEALTHY', 'Controller must be ONLINE and confirm ALL_RED before leaving fail-safe');
    }
    ctx.log('DEGRADED_CLEARED', { commandId: c.commandId, operatorId: c.operatorId, reason: s.degradedReason });
    s.degradedReason = null;
  }
  if (s.manual) ctx.log('MANUAL_OVERRIDE_RELEASED', { commandId: c.commandId, operatorId: c.operatorId, heldBy: s.manual.operatorId });
  s.manual = null;
  ctx.log('RETURN_TO_AUTOMATIC', { commandId: c.commandId, operatorId: c.operatorId });
  return ACCEPTED;
}

function reject(ctx: Ctx, c: OperatorCommand, code: string, message: string): Outcome {
  ctx.log('COMMAND_REJECTED', { commandId: c.commandId, type: c.type, operatorId: c.operatorId, code });
  return { status: 'REJECTED', code, message };
}

function onControllerResponse(ctx: Ctx, r: ControllerResponse): Outcome {
  const { s } = ctx;
  const pending = s.controller.pending;
  s.controller.lastResponseAt = ctx.now;

  if (r.result === 'OFFLINE') {
    s.controller.status = 'OFFLINE';
    s.controller.pending = null;
    setActualUnknown(ctx);
    ctx.log('CONTROLLER_OFFLINE', { commandId: r.commandId });
    degrade(ctx, 'CONTROLLER_OFFLINE');
    return ACCEPTED;
  }
  if (!pending || (r.commandId && r.commandId !== pending.commandId)) {
    ctx.log('CONTROLLER_RESPONSE_STALE', { commandId: r.commandId, result: r.result, pending: pending?.commandId ?? null });
    return { status: 'IGNORED', code: 'STALE_COMMAND', message: 'Response does not match the pending controller command (late or superseded)' };
  }
  s.controller.pending = null;
  s.controller.status = 'ONLINE';

  if (r.result === 'ACK') {
    s.actualSignals = { ...pending.signals };
    // the lamps for this clearance stage are now physically showing: start the safety timer from here
    if (s.stage !== 'GREEN' && signalsEqual(pending.signals, s.desiredSignals)) s.stageConfirmedAt = ctx.now;
    ctx.log('CONTROLLER_ACK', { commandId: pending.commandId, signals: pending.signals });
    return ACCEPTED;
  }
  if (r.result === 'NACK') {
    ctx.log('CONTROLLER_NACK', { commandId: pending.commandId });
    degrade(ctx, 'CONTROLLER_NACK');
    return ACCEPTED;
  }
  // MISMATCH: the controller did something else, so desired and actual no longer agree.
  s.actualSignals = { ...(r.reportedSignals ?? s.actualSignals) };
  ctx.log('CONTROLLER_STATE_MISMATCH', { commandId: pending.commandId, desired: pending.signals, actual: s.actualSignals });
  degrade(ctx, 'ACTUAL_STATE_MISMATCH');
  return ACCEPTED;
}

/** After a restart the physical lamps are unknown: re-run a full clearance and wait for a confirmed ALL_RED. */
function onRecover(ctx: Ctx): void {
  const { s } = ctx;
  const before = { stage: s.stage, activePhase: s.activePhase, mode: s.mode };
  s.controller.pending = null;
  s.controller.status = 'UNKNOWN';
  setActualUnknown(ctx);
  if (s.stage === 'GREEN' || s.stage === 'YELLOW') {
    // the interrupted green has ended: record it, or that phase looks like the longest-waiting one and wins again
    if (s.stage === 'GREEN' && s.activePhase) s.lastGreenEndedAt[s.activePhase] = ctx.now;
    s.nextPhase = null;
    setStage(ctx, 'YELLOW'); // fresh, full-length yellow: we cannot prove how long it was already shown
  } else {
    setStage(ctx, 'ALL_RED');
  }
  ctx.forceResend = true;
  ctx.log('RECOVERED_AFTER_RESTART', { before, resumedStage: s.stage });
}

// ---------------------------------------------------------------------------
// Time-driven state machine
// ---------------------------------------------------------------------------

function advance(ctx: Ctx): void {
  const { s, cfg } = ctx;
  for (let i = 0; i < 8; i++) {
    const before = keyOf(s);
    checkController(ctx);
    checkManualExpiry(ctx);
    resolveMode(ctx);

    // Yellow and all-red are timed from the controller's confirmation, not from when we sent the command,
    // so a slow ACK can't shorten what drivers actually see. In fail-safe we can't wait on a controller we
    // don't trust; moving toward all-red is always the safe direction, so yellow runs from command time there.
    const confirmed = s.stageConfirmedAt ?? null;
    if (s.stage === 'YELLOW') {
      // keep the displayed destination current (e.g. an emergency arriving mid-yellow); it is re-decided at all-red exit anyway
      if (s.mode === 'EMERGENCY' || s.mode === 'MANUAL') s.nextPhase = targetFromAllRed(ctx);
      const from = confirmed ?? (s.mode === 'DEGRADED' ? s.stageStartedAt : null);
      if (from !== null && ctx.now - from >= cfg.timing.yellowMs) setStage(ctx, 'ALL_RED');
    } else if (s.stage === 'ALL_RED') {
      const target = s.mode === 'DEGRADED' ? null : targetFromAllRed(ctx);
      s.nextPhase = target;
      // GREEN only after a full all-red that the controller has confirmed (desired vs actual).
      if (target && confirmed !== null && ctx.now - confirmed >= cfg.timing.allRedMs && isAllRed(s.actualSignals) && !s.controller.pending) {
        enterGreen(ctx, target);
      }
    } else {
      const target = targetWhileGreen(ctx);
      if (target !== s.activePhase) beginClearance(ctx, target);
    }
    syncSignals(ctx);
    if (keyOf(s) === before) break;
  }
}

function targetFromAllRed(ctx: Ctx): string | null {
  const { s } = ctx;
  if (s.mode === 'EMERGENCY') return s.emergency!.phaseId;
  if (s.mode === 'MANUAL') return s.manual!.phaseId;
  return pickFromAllRed(s, ctx.cfg, ctx.now);
}

function targetWhileGreen(ctx: Ctx): string | null {
  const { s } = ctx;
  if (s.mode === 'DEGRADED') return null;
  if (s.mode === 'EMERGENCY') return s.emergency!.phaseId; // pre-emption ignores min-green
  if (s.mode === 'MANUAL') return s.manual!.phaseId;
  return decideWhileGreen(s, ctx.cfg, ctx.now);
}

function beginClearance(ctx: Ctx, target: string | null): void {
  if (ctx.s.activePhase) ctx.s.lastGreenEndedAt[ctx.s.activePhase] = ctx.now;
  ctx.s.nextPhase = target;
  setStage(ctx, 'YELLOW');
}

function enterGreen(ctx: Ctx, phaseId: string): void {
  const { s } = ctx;
  if (s.stage !== 'ALL_RED') throw new SafetyViolation('GREEN may only be entered from ALL_RED');
  s.activePhase = phaseId;
  s.nextPhase = null;
  s.greenStartedAt = ctx.now;
  setStage(ctx, 'GREEN');
}

function setStage(ctx: Ctx, stage: Stage): void {
  const { s } = ctx;
  const from = s.stage;
  s.stage = stage;
  s.stageStartedAt = ctx.now;
  s.stageConfirmedAt = null;
  ctx.log('STAGE_CHANGED', { from, to: stage, phase: s.activePhase, next: s.nextPhase });
}

function resolveMode(ctx: Ctx): void {
  const { s, cfg } = ctx;
  expireStuckEmergencies(ctx);
  s.emergency = findEmergency(s, cfg);
  const mode: Mode = s.degradedReason ? 'DEGRADED' : s.emergency ? 'EMERGENCY' : s.manual ? 'MANUAL' : 'AUTOMATIC';
  if (mode !== s.mode) {
    const from = s.mode;
    s.mode = mode;
    ctx.log('MODE_CHANGED', { from, to: mode, reason: s.degradedReason ?? s.emergency?.vehicleId ?? s.manual?.operatorId ?? null });
    if (mode === 'EMERGENCY' && s.emergency) ctx.log('EMERGENCY_PREEMPTION', { ...s.emergency }, s.emergency.direction);
  }
}

/** Earliest-arrived EMERGENCY vehicle across all approaches (FIFO between competing emergencies). */
function findEmergency(s: JunctionState, cfg: JunctionConfig) {
  let found: { vehicleId: string; direction: string; phaseId: string; at: number } | null = null;
  for (const [direction, q] of Object.entries(s.queues)) {
    for (const v of q) {
      if (v.vehicleType === 'EMERGENCY' && (!found || v.arrivedAt < found.at)) {
        found = { vehicleId: v.vehicleId, direction, phaseId: phaseOfDirection(cfg, direction)!, at: v.arrivedAt };
      }
    }
  }
  return found ? { vehicleId: found.vehicleId, direction: found.direction, phaseId: found.phaseId } : null;
}

// If an emergency vehicle's CLEARED event is lost it would hold the junction forever and starve
// everyone else. After the max hold we drop it from the queue and log it so an operator can check.
function expireStuckEmergencies(ctx: Ctx): void {
  const { s, cfg } = ctx;
  const maxHold = cfg.timing.emergencyMaxHoldMs ?? 120_000;
  for (const [direction, q] of Object.entries(s.queues)) {
    const stuck = q.filter((v) => v.vehicleType === 'EMERGENCY' && ctx.now - v.arrivedAt >= maxHold);
    if (!stuck.length) continue;
    s.queues[direction] = q.filter((v) => !stuck.includes(v));
    for (const v of stuck) ctx.log('EMERGENCY_HOLD_EXPIRED', { vehicleId: v.vehicleId, heldMs: ctx.now - v.arrivedAt }, direction);
  }
}

function checkManualExpiry(ctx: Ctx): void {
  const { s } = ctx;
  if (s.manual && ctx.now >= s.manual.expiresAt) {
    ctx.log('MANUAL_OVERRIDE_EXPIRED', { operatorId: s.manual.operatorId, phaseId: s.manual.phaseId });
    s.manual = null;
  }
}

function checkController(ctx: Ctx): void {
  const { s, cfg } = ctx;
  const c = s.controller;
  if (c.pending && ctx.now - c.pending.sentAt >= cfg.timing.controllerTimeoutMs) {
    ctx.log('CONTROLLER_TIMEOUT', { commandId: c.pending.commandId, waitedMs: ctx.now - c.pending.sentAt });
    c.pending = null;
    c.status = 'UNKNOWN';
    setActualUnknown(ctx);
    degrade(ctx, 'CONTROLLER_TIMEOUT');
  }
  if (c.pending || ctx.now - c.lastSentAt < cfg.timing.controllerRetryMs) return;
  // While in fail-safe keep re-sending the safe state until the controller confirms it.
  if (s.degradedReason && !signalsEqual(s.actualSignals, s.desiredSignals)) ctx.forceResend = true;
  // Liveness: a clearance stage only advances once its lamps are confirmed. If nothing is in flight
  // and it still isn't confirmed (e.g. a MISMATCH was resolved by an operator), ask again.
  if (s.stage !== 'GREEN' && (s.stageConfirmedAt ?? null) === null) ctx.forceResend = true;
}

function degrade(ctx: Ctx, reason: string): void {
  const { s } = ctx;
  if (!s.degradedReason) {
    s.degradedReason = reason;
    ctx.log('DEGRADED_ENTERED', { reason });
  }
  resolveMode(ctx);
  if (s.stage === 'GREEN') beginClearance(ctx, null); // even fail-safe honours GREEN -> YELLOW -> ALL_RED
}

function syncSignals(ctx: Ctx): void {
  const { s, cfg } = ctx;
  const desired = computeDesired(s, cfg);
  assertSafe(desired, cfg);
  if (!signalsEqual(desired, s.desiredSignals) || ctx.forceResend) {
    s.desiredSignals = desired;
    ctx.forceResend = false;
    issueCommand(ctx);
  }
}

function issueCommand(ctx: Ctx): void {
  const { s, cfg } = ctx;
  const c = s.controller;
  if (c.pending) ctx.log('CONTROLLER_COMMAND_SUPERSEDED', { commandId: c.pending.commandId });
  c.commandSeq += 1;
  const commandId = `${cfg.id}-cmd-${c.commandSeq}`;
  c.pending = { commandId, signals: { ...s.desiredSignals }, sentAt: ctx.now };
  c.lastSentAt = ctx.now;
  ctx.effects.push({ type: 'SEND_SIGNALS', junctionId: cfg.id, commandId, signals: { ...s.desiredSignals } });
  ctx.log('CONTROLLER_COMMAND_SENT', { commandId, signals: s.desiredSignals });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function removeFromQueues(s: JunctionState, vehicleId: string): string | null {
  for (const [direction, q] of Object.entries(s.queues)) {
    const i = q.findIndex((v) => v.vehicleId === vehicleId);
    if (i >= 0) {
      q.splice(i, 1);
      return direction;
    }
  }
  return null;
}

function setActualUnknown(ctx: Ctx): void {
  for (const d of Object.keys(ctx.s.actualSignals)) ctx.s.actualSignals[d] = 'UNKNOWN';
}

function pruneVehicleRecords(ctx: Ctx): void {
  for (const [id, rec] of Object.entries(ctx.s.vehicles)) {
    if (rec.status === 'CLEARED' && ctx.now - rec.updatedAt > VEHICLE_RECORD_TTL_MS) delete ctx.s.vehicles[id];
  }
}

function signalsEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
}

function keyOf(s: JunctionState): string {
  return [s.stage, s.activePhase, s.mode, s.stageStartedAt, s.stageConfirmedAt ?? '', s.controller.pending?.commandId ?? '', s.degradedReason ?? '', s.manual?.commandId ?? ''].join('|');
}
