import { afterEach, describe, expect, it } from 'vitest';
import { SimulatedController } from '../src/app/controller.js';
import { JunctionService } from '../src/app/junctionService.js';
import { ingestTelemetry } from '../src/app/mqttIngest.js';
import { Store } from '../src/persistence/store.js';

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

async function boot() {
  const store = new Store(':memory:');
  const controller = new SimulatedController({ behavior: 'AUTO_ACK', latencyMs: 5, delayMs: 100 });
  const service = new JunctionService(store, controller);
  await service.bootstrap();
  cleanup.push(() => {
    controller.dispose();
    store.close();
  });
  return service;
}

const msg = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    event_id: 'mq-1',
    junction_id: 'A',
    direction: 'NORTH',
    type: 'VEHICLE_ARRIVED',
    vehicle_id: 'fl-1',
    vehicle_type: 'FORKLIFT',
    sequence_no: 1,
    timestamp: '2026-12-07T08:00:00Z',
    ...over,
  });

describe('MQTT telemetry ingest', () => {
  it('queues a vehicle from a valid message', async () => {
    const service = await boot();
    const r = await ingestTelemetry(service, 'factory/A/telemetry', msg());
    expect(r).toMatchObject({ ok: true, status: 'ACCEPTED', duplicate: false });
    expect(service.snapshot('A').state.queues.NORTH).toHaveLength(1);
  });

  it('treats broker redelivery as a duplicate (at-least-once)', async () => {
    const service = await boot();
    await ingestTelemetry(service, 'factory/A/telemetry', msg());
    const again = await ingestTelemetry(service, 'factory/A/telemetry', msg());
    expect(again).toMatchObject({ ok: true, duplicate: true });
    expect(service.snapshot('A').state.queues.NORTH).toHaveLength(1);
  });

  it('rejects bad payloads without touching state', async () => {
    const service = await boot();
    expect(await ingestTelemetry(service, 'factory/A/telemetry', '{not json')).toMatchObject({ ok: false, reason: 'MALFORMED_JSON' });
    expect(await ingestTelemetry(service, 'factory/A/telemetry', msg({ vehicle_type: 'TANK' }))).toMatchObject({ ok: false, reason: 'VALIDATION_FAILED' });
    expect(await ingestTelemetry(service, 'factory/B/telemetry', msg())).toMatchObject({ ok: false, reason: 'TOPIC_MISMATCH' });
    expect(await ingestTelemetry(service, 'factory/Z/telemetry', msg({ junction_id: 'Z' }))).toMatchObject({ ok: false, reason: 'UNKNOWN_JUNCTION' });
    expect(service.snapshot('A').state.queues.NORTH ?? []).toHaveLength(0);
  });
});
