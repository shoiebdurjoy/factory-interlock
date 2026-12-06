import { buildConfig } from '../src/domain/config.js';
import { createInitialState, process } from '../src/domain/engine.js';
import type { AuditDraft, ControllerResult, EngineInput, JunctionConfig, JunctionState, Outcome, Signals, VehicleType } from '../src/domain/types.js';

export type ControllerMode = 'AUTO_ACK' | 'SILENT' | 'NACK';

// fake clock + fake controller around the pure engine
export class Sim {
  cfg: JunctionConfig;
  state: JunctionState;
  now = 0;
  audit: AuditDraft[] = [];
  history: { t: number; desired: Signals; actual: Record<string, string>; stage: string }[] = [];
  controller: ControllerMode = 'AUTO_ACK';
  private seq = 0;
  private outbox: { commandId: string }[] = [];

  constructor(cfg?: JunctionConfig) {
    this.cfg = cfg ?? buildConfig({ id: 'A', name: 'Junction A' });
    const r = createInitialState(this.cfg, this.now);
    this.state = r.state;
    this.collect(r.audit, r.effects);
  }

  private collect(audit: AuditDraft[], effects: { commandId: string }[]) {
    this.audit.push(...audit);
    this.outbox.push(...effects.map((e) => ({ commandId: e.commandId })));
    this.history.push({ t: this.now, desired: { ...this.state.desiredSignals }, actual: { ...this.state.actualSignals }, stage: this.state.stage });
  }

  input(i: EngineInput): Outcome {
    const r = process(this.state, this.cfg, i, this.now);
    this.state = r.state;
    this.collect(r.audit, r.effects);
    return r.outcome;
  }

  flushController() {
    const pending = this.outbox.splice(0);
    if (this.controller === 'SILENT') return;
    for (const p of pending) {
      const result: ControllerResult = this.controller === 'NACK' ? 'NACK' : 'ACK';
      this.input({ kind: 'CONTROLLER_RESPONSE', response: { commandId: p.commandId, result } });
    }
  }

  advance(ms: number, step = 100) {
    const end = this.now + ms;
    while (this.now < end) {
      this.now = Math.min(end, this.now + step);
      this.input({ kind: 'TICK' });
      this.flushController();
    }
  }

  arrive(direction: string, vehicleType: VehicleType = 'FORKLIFT', vehicleId = `v${++this.seq}`, sequenceNo = 1) {
    const out = this.input({
      kind: 'TELEMETRY',
      event: { eventId: `e-${vehicleId}-${sequenceNo}`, junctionId: this.cfg.id, direction, type: 'VEHICLE_ARRIVED', vehicleId, vehicleType, sequenceNo, timestamp: new Date(this.now).toISOString() },
    });
    this.flushController();
    return { vehicleId, out };
  }

  clear(direction: string, vehicleId: string, sequenceNo = 2, vehicleType: VehicleType = 'FORKLIFT') {
    const out = this.input({
      kind: 'TELEMETRY',
      event: { eventId: `e-${vehicleId}-${sequenceNo}`, junctionId: this.cfg.id, direction, type: 'VEHICLE_CLEARED', vehicleId, vehicleType, sequenceNo, timestamp: new Date(this.now).toISOString() },
    });
    this.flushController();
    return out;
  }

  green(): string[] {
    return Object.entries(this.state.desiredSignals).filter(([, c]) => c === 'GREEN').map(([d]) => d);
  }

  queueSize(direction: string) {
    return this.state.queues[direction].length;
  }
}
