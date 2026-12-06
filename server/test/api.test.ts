import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SimulatedController } from '../src/app/controller.js';
import { JunctionService } from '../src/app/junctionService.js';
import { createApp } from '../src/http/app.js';
import { Store } from '../src/persistence/store.js';

const running: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (running.length) await running.pop()!();
});

async function boot(dbFile = ':memory:') {
  const store = new Store(dbFile);
  const controller = new SimulatedController({ behavior: 'AUTO_ACK', latencyMs: 5, delayMs: 100 });
  const service = new JunctionService(store, controller);
  await service.bootstrap();
  service.start(20);
  const server = createApp(service, controller).listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const stop = async () => {
    service.stop();
    controller.dispose();
    await new Promise<void>((r) => server.close(() => r()));
    store.close();
  };
  running.push(stop);
  return { base, service, stop };
}

const post = (base: string, path: string, body: unknown) =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

let n = 0;
const event = (over: Record<string, unknown> = {}) => ({
  event_id: `evt-${++n}`,
  junction_id: 'A',
  direction: 'NORTH',
  type: 'VEHICLE_ARRIVED',
  vehicle_id: `veh-${n}`,
  vehicle_type: 'FORKLIFT',
  sequence_no: 1,
  timestamp: new Date().toISOString(),
  ...over,
});

describe('telemetry API', () => {
  it('rejects malformed payloads with 400 and field-level issues', async () => {
    const { base } = await boot();
    const res = await post(base, '/api/telemetry/events', { event_id: 'x', vehicle_type: 'BICYCLE' });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('VALIDATION_FAILED');
    expect(body.issues.length).toBeGreaterThan(0);
  });

  it('deduplicates by event_id', async () => {
    const { base, service } = await boot();
    const e = event();
    expect((await post(base, '/api/telemetry/events', e)).status).toBe(202);
    const again = await post(base, '/api/telemetry/events', e);
    expect(again.status).toBe(200);
    expect((await again.json()).status).toBe('duplicate');
    expect(service.snapshot('A').state.queues.NORTH).toHaveLength(1);
  });

  it('keeps the state machine consistent under a burst of concurrent requests', async () => {
    const { base, service } = await boot();
    const burst = Array.from({ length: 40 }, (_, i) => event({ direction: ['NORTH', 'EAST', 'SOUTH', 'WEST'][i % 4] }));
    const dup = burst.slice(0, 10); // same event ids again, interleaved
    const results = await Promise.all([...burst, ...dup].map((e) => post(base, '/api/telemetry/events', e)));
    expect(results.every((r) => r.status === 202 || r.status === 200)).toBe(true);
    const snap = service.snapshot('A');
    expect(snap.derived.queueTotal).toBe(40);
    const lit = snap.config.phases.filter((p) => p.directions.some((d) => snap.state.desiredSignals[d] !== 'RED'));
    expect(lit.length).toBeLessThanOrEqual(1);
  });
});

describe('commands & junctions', () => {
  it('manual override arbitration over HTTP (409 for a second operator)', async () => {
    const { base } = await boot();
    const ok = await post(base, '/api/junctions/A/commands', { type: 'MANUAL_GREEN_REQUEST', command_id: 'c-1', operator_id: 'alice', phase_id: 'EW', duration_s: 30 });
    expect(ok.status).toBe(202);
    const no = await post(base, '/api/junctions/A/commands', { type: 'MANUAL_GREEN_REQUEST', command_id: 'c-2', operator_id: 'bob', phase_id: 'NS' });
    expect(no.status).toBe(409);
    expect((await no.json()).code).toBe('MANUAL_LOCKED_BY_OTHER_OPERATOR');

    // bob can't take the lock away by releasing it either; alice can
    const steal = await post(base, '/api/junctions/A/commands', { type: 'RETURN_TO_AUTOMATIC', command_id: 'c-3', operator_id: 'bob' });
    expect(steal.status).toBe(409);
    const release = await post(base, '/api/junctions/A/commands', { type: 'RETURN_TO_AUTOMATIC', command_id: 'c-4', operator_id: 'alice' });
    expect(release.status).toBe(202);

    // history type filter is a prefix match
    const hist = await (await fetch(`${base}/api/junctions/A/history?type=MANUAL_OVERRIDE`)).json();
    expect(hist.items.map((r: { type: string }) => r.type).sort()).toEqual(['MANUAL_OVERRIDE_ACCEPTED', 'MANUAL_OVERRIDE_RELEASED']);
  });

  it('refuses raw signal writes (only intents are accepted)', async () => {
    const { base } = await boot();
    const res = await post(base, '/api/junctions/A/commands', { type: 'SET_SIGNALS', command_id: 'c-9', operator_id: 'x', signals: { NORTH: 'GREEN' } });
    expect(res.status).toBe(400);
  });

  it('creates Junction B dynamically and filters its history', async () => {
    const { base } = await boot();
    const res = await post(base, '/api/junctions', { id: 'B', name: 'Junction B', phases: [{ id: 'DOCK', directions: ['DOCK_IN', 'DOCK_OUT'] }, { id: 'AISLE', directions: ['AISLE'] }] });
    expect(res.status).toBe(201);
    expect((await post(base, '/api/telemetry/events', event({ junction_id: 'B', direction: 'AISLE' }))).status).toBe(202);
    expect((await post(base, '/api/telemetry/events', event({ junction_id: 'B', direction: 'NORTH' }))).status).toBe(422);
    const hist = await (await fetch(`${base}/api/junctions/B/history?type=VEHICLE_ARRIVED`)).json();
    expect(hist.items).toHaveLength(1);
    expect(hist.items[0].direction).toBe('AISLE');
  });
});

describe('crash recovery', () => {
  it('queues, mode and audit log survive a restart; recovery is audited', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'interlock-'));
    const file = join(dir, 'test.db');
    try {
      const first = await boot(file);
      await post(first.base, '/api/telemetry/events', event({ direction: 'EAST', vehicle_type: 'TRUCK' }));
      await post(first.base, '/api/junctions/A/commands', { type: 'MANUAL_GREEN_REQUEST', command_id: 'keep-1', operator_id: 'alice', phase_id: 'EW', duration_s: 120 });
      await first.stop();
      running.pop();

      const second = await boot(file);
      const snap = second.service.snapshot('A');
      expect(snap.state.queues.EAST).toHaveLength(1);
      expect(snap.state.manual?.operatorId).toBe('alice');
      const hist = await (await fetch(`${second.base}/api/junctions/A/history?type=RECOVERED_AFTER_RESTART`)).json();
      expect(hist.items).toHaveLength(1);
      // the same command id after restart is still recognised as a duplicate
      const dup = await post(second.base, '/api/junctions/A/commands', { type: 'MANUAL_GREEN_REQUEST', command_id: 'keep-1', operator_id: 'alice', phase_id: 'EW' });
      expect((await dup.json()).status).toBe('duplicate');
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Windows may still hold the WAL file for a moment; the OS temp dir is cleaned anyway
      }
    }
  });
});
