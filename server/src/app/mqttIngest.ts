import mqtt, { type MqttClient } from 'mqtt';
import { ZodError } from 'zod';
import { telemetrySchema, toTelemetryInput } from '../http/schemas.js';
import { NotFoundError, type JunctionService } from './junctionService.js';

export const TELEMETRY_TOPIC = 'factory/+/telemetry';

export type IngestResult =
  | { ok: true; status: string; duplicate: boolean }
  | { ok: false; reason: 'MALFORMED_JSON' | 'VALIDATION_FAILED' | 'UNKNOWN_JUNCTION' | 'TOPIC_MISMATCH'; detail?: string };

/**
 * Handle one MQTT message. Kept separate from the client so it can be tested without a broker.
 * MQTT is at-least-once, so redelivery is expected; event_id idempotency makes it harmless.
 */
export async function ingestTelemetry(service: JunctionService, topic: string, payload: Buffer | string): Promise<IngestResult> {
  let raw: unknown;
  try {
    raw = JSON.parse(payload.toString());
  } catch {
    return { ok: false, reason: 'MALFORMED_JSON' };
  }
  try {
    const e = telemetrySchema.parse(raw);
    // topic is factory/<junction>/telemetry; refuse payloads that claim a different junction
    const topicJunction = topic.split('/')[1];
    if (topicJunction && topicJunction !== e.junction_id) return { ok: false, reason: 'TOPIC_MISMATCH', detail: `${topicJunction} != ${e.junction_id}` };
    const r = await service.submit(e.junction_id, toTelemetryInput(e), { kind: 'event', key: e.event_id });
    return { ok: true, status: r.outcome.status, duplicate: r.duplicate };
  } catch (err) {
    if (err instanceof ZodError) return { ok: false, reason: 'VALIDATION_FAILED', detail: err.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ') };
    if (err instanceof NotFoundError) return { ok: false, reason: 'UNKNOWN_JUNCTION', detail: err.message };
    throw err;
  }
}

export function startMqttIngest(url: string, service: JunctionService, log = console): MqttClient {
  const client = mqtt.connect(url, { reconnectPeriod: 2_000 });
  client.on('connect', () => {
    client.subscribe(TELEMETRY_TOPIC, { qos: 1 }, (err) => {
      if (err) log.error('[mqtt] subscribe failed', err);
      else log.log(`[mqtt] subscribed to ${TELEMETRY_TOPIC} on ${url}`);
    });
  });
  client.on('message', (topic, payload) => {
    ingestTelemetry(service, topic, payload)
      .then((r) => {
        if (!r.ok) log.warn(`[mqtt] rejected message on ${topic}: ${r.reason}${r.detail ? ` (${r.detail})` : ''}`);
      })
      .catch((err) => log.error('[mqtt] ingest error', err));
  });
  client.on('error', (err) => log.error('[mqtt]', err.message));
  return client;
}
