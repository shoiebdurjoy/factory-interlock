import { describe, expect, it } from 'vitest';
import { buildConfig } from '../src/domain/config.js';
import { Sim } from './harness.js';

describe('startup & basic scheduling', () => {
  it('starts in a controller-confirmed ALL_RED and serves the first arrival', () => {
    const sim = new Sim();
    expect(sim.state.stage).toBe('ALL_RED');
    sim.advance(100);
    expect(Object.values(sim.state.actualSignals).every((c) => c === 'RED')).toBe(true);
    sim.arrive('NORTH');
    sim.advance(2_100);
    expect(sim.state.stage).toBe('GREEN');
    expect(sim.green().sort()).toEqual(['NORTH', 'SOUTH']);
  });

  it('never serves a phase without demand and rests in ALL_RED when idle', () => {
    const sim = new Sim();
    sim.advance(10_000);
    expect(sim.state.stage).toBe('ALL_RED');
    expect(sim.state.activePhase).toBeNull();
  });
});

describe('mandatory clearance sequence', () => {
  it('GREEN -> YELLOW (>=5s) -> ALL_RED (>=2s) -> GREEN, never GREEN -> GREEN', () => {
    const sim = new Sim();
    const { vehicleId } = sim.arrive('NORTH');
    sim.advance(3_000);
    expect(sim.state.activePhase).toBe('NS');
    sim.arrive('EAST', 'TRUCK');
    sim.clear('NORTH', vehicleId);
    sim.advance(8_000); // min green
    const stages = sim.audit.filter((a) => a.type === 'STAGE_CHANGED').map((a) => ({ to: a.details.to, t: a.ts }));
    const yellow = stages.find((s, i) => s.to === 'YELLOW' && i > 0)!;
    expect(yellow).toBeDefined();
    sim.advance(10_000);
    const after = sim.audit.filter((a) => a.type === 'STAGE_CHANGED' && a.ts >= yellow.t).map((a) => ({ to: a.details.to, t: a.ts }));
    expect(after.map((s) => s.to).slice(0, 3)).toEqual(['YELLOW', 'ALL_RED', 'GREEN']);
    expect(after[1].t - after[0].t).toBeGreaterThanOrEqual(5_000);
    expect(after[2].t - after[1].t).toBeGreaterThanOrEqual(2_000);
    expect(sim.green().sort()).toEqual(['EAST', 'WEST']);
  });

  it('waits for the controller to CONFIRM all-red before giving the next green', () => {
    const sim = new Sim();
    const { vehicleId } = sim.arrive('NORTH');
    sim.advance(3_000);
    sim.arrive('EAST');
    sim.clear('NORTH', vehicleId);
    sim.controller = 'SILENT';
    sim.advance(8_000 + 5_000 + 2_000); // through yellow and all-red, but no ACK ever arrives
    expect(sim.green()).toEqual([]);
    expect(sim.state.mode).toBe('DEGRADED');
  });

  it('times all-red from the controller confirmation, so a late ACK cannot shorten it', () => {
    const sim = new Sim();
    const { vehicleId } = sim.arrive('NORTH');
    sim.advance(3_000);
    sim.arrive('EAST');
    sim.clear('NORTH', vehicleId);
    while (sim.state.stage !== 'YELLOW') sim.advance(100);
    sim.advance(100); // yellow acked

    // from here the controller sits on the all-red command for 2.4s (just inside the ack timeout)
    sim.controller = 'SILENT';
    while ((sim.state.stage as string) !== 'ALL_RED') sim.advance(100);
    const commandId = sim.state.controller.pending!.commandId;
    sim.advance(2_400);
    expect(sim.state.stage).toBe('ALL_RED');
    sim.input({ kind: 'CONTROLLER_RESPONSE', response: { commandId, result: 'ACK' } });
    sim.controller = 'AUTO_ACK';

    // old behaviour went GREEN right here; the lamps must show all-red for the full 2s first
    expect(sim.green()).toEqual([]);
    sim.advance(1_900);
    expect(sim.green()).toEqual([]);
    sim.advance(300);
    expect(sim.green().sort()).toEqual(['EAST', 'WEST']);
  });
});

describe('telemetry ingestion', () => {
  it('ignores out-of-order (stale) sequence numbers and never goes below zero', () => {
    const sim = new Sim();
    const { vehicleId } = sim.arrive('NORTH', 'FORKLIFT', 'f1', 1);
    expect(sim.queueSize('NORTH')).toBe(1);
    expect(sim.clear('NORTH', vehicleId, 3).status).toBe('ACCEPTED');
    expect(sim.queueSize('NORTH')).toBe(0);
    // late duplicate CLEARED and a late ARRIVED with a lower sequence are both stale
    expect(sim.clear('NORTH', vehicleId, 3).status).toBe('IGNORED');
    expect(sim.arrive('NORTH', 'FORKLIFT', 'f1', 2).out.status).toBe('IGNORED');
    expect(sim.queueSize('NORTH')).toBe(0);
  });

  it('a CLEARED that overtakes its ARRIVED leaves no phantom vehicle', () => {
    const sim = new Sim();
    expect(sim.clear('EAST', 't9', 2).status).toBe('ACCEPTED');
    expect(sim.arrive('EAST', 'TRUCK', 't9', 1).out.status).toBe('IGNORED');
    expect(sim.queueSize('EAST')).toBe(0);
  });

  it('rejects unknown directions', () => {
    const sim = new Sim();
    expect(sim.arrive('UP').out).toMatchObject({ status: 'REJECTED', code: 'UNKNOWN_DIRECTION' });
  });
});

describe('scheduling', () => {
  it('prefers the phase with higher priority / larger queue after min green', () => {
    const sim = new Sim();
    sim.arrive('NORTH', 'EMPLOYEE_VEHICLE');
    sim.advance(3_000);
    expect(sim.state.activePhase).toBe('NS');
    for (let i = 0; i < 3; i++) sim.arrive('EAST', 'TRUCK');
    sim.advance(8_000 + 5_000 + 2_500);
    expect(sim.state.activePhase).toBe('EW');
  });

  it('starvation protection eventually serves a low-priority phase', () => {
    const cfg = buildConfig({ id: 'S', name: 'S', timing: { maxGreenMs: 600_000, starvationMs: 20_000 } });
    const sim = new Sim(cfg);
    sim.arrive('WEST', 'EMPLOYEE_VEHICLE');
    sim.advance(3_000);
    expect(sim.state.activePhase).toBe('EW');
    // keep EW busy with trucks so it always out-scores a single forklift on NS
    sim.arrive('NORTH', 'EMPLOYEE_VEHICLE');
    for (let i = 0; i < 6; i++) sim.arrive('EAST', 'TRUCK');
    sim.advance(45_000);
    expect(sim.audit.some((a) => a.type === 'STAGE_CHANGED' && a.details.to === 'GREEN' && a.details.phase === 'NS')).toBe(true);
  });
});

describe('emergency pre-emption', () => {
  it('immediately clears the conflicting phase (ignoring min green) and serves the emergency', () => {
    const sim = new Sim();
    sim.arrive('NORTH');
    sim.advance(3_000);
    expect(sim.state.activePhase).toBe('NS');
    const t0 = sim.now;
    sim.arrive('EAST', 'EMERGENCY', 'amb-1');
    expect(sim.state.mode).toBe('EMERGENCY');
    expect(sim.state.stage).toBe('YELLOW'); // no waiting for min-green
    sim.advance(7_500);
    expect(sim.green().sort()).toEqual(['EAST', 'WEST']);
    expect(sim.now - t0).toBeLessThan(8_000);
    sim.clear('EAST', 'amb-1', 2, 'EMERGENCY');
    expect(sim.state.mode).toBe('AUTOMATIC');
  });

  it('emergency during MANUAL suspends manual, which resumes afterwards if not expired', () => {
    const sim = new Sim();
    sim.advance(100);
    expect(sim.input({ kind: 'COMMAND', command: { type: 'MANUAL_GREEN_REQUEST', commandId: 'c1', operatorId: 'op-a', phaseId: 'NS', durationS: 120 } }).status).toBe('ACCEPTED');
    sim.advance(3_000);
    expect(sim.state.mode).toBe('MANUAL');
    sim.arrive('WEST', 'EMERGENCY', 'fire-1');
    expect(sim.state.mode).toBe('EMERGENCY');
    sim.advance(8_000);
    expect(sim.state.activePhase).toBe('EW');
    sim.clear('WEST', 'fire-1', 2, 'EMERGENCY');
    expect(sim.state.mode).toBe('MANUAL');
    sim.advance(8_000);
    expect(sim.state.activePhase).toBe('NS');
  });

  it('rejects manual override while an emergency is active', () => {
    const sim = new Sim();
    sim.arrive('NORTH', 'EMERGENCY');
    const out = sim.input({ kind: 'COMMAND', command: { type: 'MANUAL_GREEN_REQUEST', commandId: 'c2', operatorId: 'op', phaseId: 'EW' } });
    expect(out).toMatchObject({ status: 'REJECTED', code: 'EMERGENCY_ACTIVE' });
  });
});

describe('manual override arbitration', () => {
  it('locks to the first operator; others are rejected until release or expiry', () => {
    const sim = new Sim();
    sim.input({ kind: 'COMMAND', command: { type: 'MANUAL_GREEN_REQUEST', commandId: 'm1', operatorId: 'alice', phaseId: 'NS', durationS: 30 } });
    const bob = sim.input({ kind: 'COMMAND', command: { type: 'MANUAL_GREEN_REQUEST', commandId: 'm2', operatorId: 'bob', phaseId: 'EW' } });
    expect(bob).toMatchObject({ status: 'REJECTED', code: 'MANUAL_LOCKED_BY_OTHER_OPERATOR' });
    // the holder may change their own request
    expect(sim.input({ kind: 'COMMAND', command: { type: 'MANUAL_GREEN_REQUEST', commandId: 'm3', operatorId: 'alice', phaseId: 'EW', durationS: 30 } }).status).toBe('ACCEPTED');
  });

  it('expires automatically and returns to AUTOMATIC', () => {
    const sim = new Sim();
    sim.input({ kind: 'COMMAND', command: { type: 'MANUAL_GREEN_REQUEST', commandId: 'm1', operatorId: 'alice', phaseId: 'NS', durationS: 10 } });
    sim.advance(3_000);
    expect(sim.state.mode).toBe('MANUAL');
    sim.advance(8_000);
    expect(sim.state.mode).toBe('AUTOMATIC');
    expect(sim.audit.some((a) => a.type === 'MANUAL_OVERRIDE_EXPIRED')).toBe(true);
  });
});

describe('desired vs actual / fail-safe', () => {
  it('controller timeout -> DEGRADED -> clearance to ALL_RED, retried until confirmed', () => {
    const sim = new Sim();
    const { vehicleId } = sim.arrive('NORTH');
    sim.advance(3_000);
    sim.controller = 'SILENT';
    sim.arrive('EAST');
    sim.clear('NORTH', vehicleId);
    sim.advance(16_000);
    expect(sim.state.mode).toBe('DEGRADED');
    expect(sim.state.desiredSignals).toEqual({ NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' });
    // cannot leave fail-safe while the controller is unhealthy
    expect(sim.input({ kind: 'COMMAND', command: { type: 'RETURN_TO_AUTOMATIC', commandId: 'r1', operatorId: 'op' } })).toMatchObject({ status: 'REJECTED', code: 'CONTROLLER_NOT_HEALTHY' });
    sim.controller = 'AUTO_ACK';
    sim.advance(4_000); // next retry gets ACKed
    expect(Object.values(sim.state.actualSignals).every((c) => c === 'RED')).toBe(true);
    expect(sim.input({ kind: 'COMMAND', command: { type: 'RETURN_TO_AUTOMATIC', commandId: 'r2', operatorId: 'op' } }).status).toBe('ACCEPTED');
    expect(sim.state.mode).toBe('AUTOMATIC');
  });

  it('NACK enters fail-safe', () => {
    const sim = new Sim();
    sim.advance(100);
    sim.controller = 'NACK';
    sim.arrive('NORTH');
    sim.advance(2_500);
    expect(sim.state.mode).toBe('DEGRADED');
    expect(sim.state.degradedReason).toBe('CONTROLLER_NACK');
  });

  it('MISMATCH (actual differs from desired) enters fail-safe', () => {
    const sim = new Sim();
    sim.advance(100);
    sim.controller = 'SILENT';
    sim.arrive('NORTH');
    sim.advance(2_100);
    const pending = sim.state.controller.pending!;
    sim.input({ kind: 'CONTROLLER_RESPONSE', response: { commandId: pending.commandId, result: 'MISMATCH', reportedSignals: { NORTH: 'RED', SOUTH: 'GREEN', EAST: 'RED', WEST: 'RED' } } });
    expect(sim.state.mode).toBe('DEGRADED');
    expect(sim.state.degradedReason).toBe('ACTUAL_STATE_MISMATCH');
  });

  it('late (stale) ACK for a superseded command is ignored', () => {
    const sim = new Sim();
    sim.controller = 'SILENT';
    const first = sim.state.controller.pending!.commandId;
    sim.advance(3_000); // timeout, re-send
    const out = sim.input({ kind: 'CONTROLLER_RESPONSE', response: { commandId: first, result: 'ACK' } });
    expect(out.code).toBe('STALE_COMMAND');
  });

  it('EMERGENCY cannot get a green while DEGRADED (stays ALL_RED)', () => {
    const sim = new Sim();
    sim.controller = 'SILENT';
    sim.advance(3_000);
    sim.arrive('EAST', 'EMERGENCY');
    sim.advance(10_000);
    expect(sim.state.mode).toBe('DEGRADED');
    expect(sim.green()).toEqual([]);
    expect(sim.audit.some((a) => a.type === 'EMERGENCY_BLOCKED_DEGRADED')).toBe(true);
  });
});

describe('crash recovery', () => {
  it('RECOVER mid-green re-runs a full clearance and waits for a confirmed ALL_RED', () => {
    const sim = new Sim();
    sim.arrive('NORTH');
    sim.advance(3_000);
    expect(sim.state.stage).toBe('GREEN');
    sim.input({ kind: 'RECOVER' });
    expect(sim.state.stage).toBe('YELLOW');
    expect(Object.values(sim.state.actualSignals).every((c) => c === 'UNKNOWN')).toBe(true);
    sim.advance(5_000 + 2_500);
    expect(sim.state.stage).toBe('GREEN'); // queue preserved => NS served again
    expect(sim.queueSize('NORTH')).toBe(1);
  });
});

describe('multi-junction configuration', () => {
  it('supports arbitrary phase layouts (e.g. a T-junction with 3 phases)', () => {
    const cfg = buildConfig({ id: 'B', name: 'Junction B', phases: [{ id: 'P1', directions: ['DOCK'] }, { id: 'P2', directions: ['AISLE_1'] }, { id: 'P3', directions: ['AISLE_2'] }] });
    const sim = new Sim(cfg);
    sim.arrive('AISLE_2', 'TRUCK');
    sim.advance(2_500);
    expect(sim.green()).toEqual(['AISLE_2']);
  });

});

describe('regressions found in review', () => {
  it('never gets stuck in an unconfirmed YELLOW after a MISMATCH is resolved', () => {
    const sim = new Sim();
    const { vehicleId } = sim.arrive('NORTH');
    sim.advance(3_000);
    sim.clear('NORTH', vehicleId);
    sim.arrive('NORTH');
    sim.advance(1_000);
    expect(sim.green().sort()).toEqual(['NORTH', 'SOUTH']);

    // emergency on EAST -> yellow command; controller answers MISMATCH reporting all lamps RED
    sim.controller = 'SILENT';
    sim.arrive('EAST', 'EMERGENCY', 'amb-1');
    expect(sim.state.stage).toBe('YELLOW');
    const commandId = sim.state.controller.pending!.commandId;
    const allRed = Object.fromEntries(Object.keys(sim.state.desiredSignals).map((d) => [d, 'RED' as const]));
    sim.input({ kind: 'CONTROLLER_RESPONSE', response: { commandId, result: 'MISMATCH', reportedSignals: allRed } });
    expect(sim.state.mode).toBe('DEGRADED');

    // lamps show all-red but we still want yellow: that is not "healthy"
    sim.controller = 'AUTO_ACK';
    const early = sim.input({ kind: 'COMMAND', command: { type: 'RETURN_TO_AUTOMATIC', commandId: 'r1', operatorId: 'op' } });
    expect(early.code).toBe('CONTROLLER_NOT_HEALTHY');

    // retries bring the controller back in sync; after recovery the emergency is served
    sim.advance(10_000);
    const ok = sim.input({ kind: 'COMMAND', command: { type: 'RETURN_TO_AUTOMATIC', commandId: 'r2', operatorId: 'op' } });
    expect(ok.status).toBe('ACCEPTED');
    sim.advance(10_000);
    expect(sim.state.mode).toBe('EMERGENCY');
    expect(sim.green().sort()).toEqual(['EAST', 'WEST']);
  });

  it('after a restart mid-green, the interrupted phase does not get green again ahead of a waiting one', () => {
    // same demand on both phases: the only thing deciding is how long each has waited
    const sim = new Sim();
    const first = sim.arrive('EAST');
    sim.advance(3_000);
    expect(sim.green().sort()).toEqual(['EAST', 'WEST']);
    sim.clear('EAST', first.vehicleId);
    sim.arrive('EAST'); // arrives first, while EW is green
    sim.advance(1_500);
    sim.arrive('NORTH');
    sim.advance(1_000); // still inside EW's min green
    sim.input({ kind: 'RECOVER' });
    sim.advance(12_000);
    expect(sim.green().sort()).toEqual(['NORTH', 'SOUTH']);
  });

  it('drops an emergency that never reports CLEARED after the max hold, so other phases are served again', () => {
    const sim = new Sim();
    sim.arrive('EAST', 'EMERGENCY', 'amb-lost');
    sim.arrive('NORTH');
    sim.advance(20_000);
    expect(sim.state.mode).toBe('EMERGENCY');
    expect(sim.green().sort()).toEqual(['EAST', 'WEST']);

    sim.advance(120_000); // CLEARED never arrives
    expect(sim.state.mode).toBe('AUTOMATIC');
    expect(sim.audit.some((a) => a.type === 'EMERGENCY_HOLD_EXPIRED')).toBe(true);
    sim.advance(20_000);
    expect(sim.green().sort()).toEqual(['NORTH', 'SOUTH']);
  });
});
