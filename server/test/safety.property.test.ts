/**
 * Property-based safety proof: thousands of random interleavings of arrivals, clearances, emergencies,
 * manual overrides, controller faults and time jumps. After EVERY step the hard invariants must hold.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { assertSafe, isAllRed } from '../src/domain/engine.js';
import { VEHICLE_TYPES } from '../src/domain/types.js';
import { Sim } from './harness.js';

const DIRS = ['NORTH', 'SOUTH', 'EAST', 'WEST'];

const action = fc.oneof(
  fc.record({ k: fc.constant('arrive' as const), d: fc.constantFrom(...DIRS), t: fc.constantFrom(...VEHICLE_TYPES), v: fc.integer({ min: 1, max: 12 }), s: fc.integer({ min: 1, max: 6 }) }),
  fc.record({ k: fc.constant('clear' as const), d: fc.constantFrom(...DIRS), v: fc.integer({ min: 1, max: 12 }), s: fc.integer({ min: 1, max: 6 }) }),
  fc.record({ k: fc.constant('manual' as const), op: fc.constantFrom('alice', 'bob'), p: fc.constantFrom('NS', 'EW'), dur: fc.integer({ min: 5, max: 90 }) }),
  fc.record({ k: fc.constant('auto' as const) }),
  fc.record({ k: fc.constant('ctrl' as const), m: fc.constantFrom('AUTO_ACK', 'AUTO_ACK', 'AUTO_ACK', 'SILENT', 'NACK') }),
  fc.record({ k: fc.constant('wait' as const), ms: fc.integer({ min: 50, max: 15_000 }) }),
);

function checkTimeline(sim: Sim) {
  const h = sim.history;
  for (let i = 0; i < h.length; i++) {
    // 1. never two conflicting phases lit
    assertSafe(h[i].desired, sim.cfg);
    if (i === 0) continue;
    for (const d of DIRS) {
      const prev = h[i - 1].desired[d];
      const cur = h[i].desired[d];
      // 2. GREEN may only be left through YELLOW
      if (prev === 'GREEN' && cur === 'RED') throw new Error(`${d} went GREEN->RED without YELLOW at t=${h[i].t}`);
      if (prev === 'YELLOW' && cur === 'GREEN') throw new Error(`${d} went YELLOW->GREEN at t=${h[i].t}`);
      if (prev !== 'GREEN' && cur === 'GREEN') {
        // 3. a new GREEN needs >= allRed of confirmed ALL_RED right before it
        let j = i - 1;
        while (j >= 0 && isAllRed(h[j].desired)) j--;
        const allRedSince = h[j + 1]?.t ?? 0;
        if (h[i].t - allRedSince < sim.cfg.timing.allRedMs) throw new Error(`ALL_RED too short before GREEN at t=${h[i].t}`);
        if (!isAllRed(h[i - 1].actual)) throw new Error(`GREEN given without controller-confirmed ALL_RED at t=${h[i].t}`);
      }
    }
  }
  // 4. every YELLOW lasted at least yellowMs
  let yellowStart: number | null = null;
  for (const e of h) {
    const lit = Object.values(e.desired).some((c) => c === 'YELLOW');
    if (lit && yellowStart === null) yellowStart = e.t;
    if (!lit && yellowStart !== null) {
      if (e.t - yellowStart < sim.cfg.timing.yellowMs) throw new Error(`YELLOW lasted only ${e.t - yellowStart}ms`);
      yellowStart = null;
    }
  }
}

describe('hard safety invariants hold under random event storms', () => {
  it('no conflicting greens, mandatory clearance, confirmed all-red, non-negative queues', () => {
    fc.assert(
      fc.property(fc.array(action, { minLength: 5, maxLength: 80 }), (actions) => {
        const sim = new Sim();
        for (const a of actions) {
          switch (a.k) {
            case 'arrive':
              sim.arrive(a.d, a.t, `veh-${a.v}`, a.s);
              break;
            case 'clear':
              sim.clear(a.d, `veh-${a.v}`, a.s);
              break;
            case 'manual':
              sim.input({ kind: 'COMMAND', command: { type: 'MANUAL_GREEN_REQUEST', commandId: `m${sim.now}`, operatorId: a.op, phaseId: a.p, durationS: a.dur } });
              break;
            case 'auto':
              sim.input({ kind: 'COMMAND', command: { type: 'RETURN_TO_AUTOMATIC', commandId: `r${sim.now}`, operatorId: 'alice' } });
              break;
            case 'ctrl':
              sim.controller = a.m as Sim['controller'];
              break;
            case 'wait':
              sim.advance(a.ms);
              break;
          }
          for (const d of DIRS) expect(sim.queueSize(d)).toBeGreaterThanOrEqual(0);
          // a vehicle id is never queued twice
          const ids = DIRS.flatMap((d) => sim.state.queues[d].map((v) => v.vehicleId));
          expect(new Set(ids).size).toBe(ids.length);
        }
        sim.advance(20_000);
        checkTimeline(sim);
      }),
      { numRuns: 400 },
    );
  });
});
