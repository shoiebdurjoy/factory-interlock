import { z } from 'zod';
import { VEHICLE_TYPES } from '../domain/types.js';
import { CONTROLLER_BEHAVIORS } from '../app/controller.js';

const id = z.string().trim().min(1).max(64);
const direction = z.string().trim().toUpperCase().pipe(z.string().regex(/^[A-Z0-9_]{1,32}$/));

// wire format follows the spec (snake_case)
export const telemetrySchema = z
  .object({
    event_id: id,
    junction_id: id,
    direction,
    type: z.enum(['VEHICLE_ARRIVED', 'VEHICLE_CLEARED']),
    vehicle_id: id,
    vehicle_type: z.enum(VEHICLE_TYPES),
    sequence_no: z.number().int().nonnegative(),
    timestamp: z.string().datetime({ offset: true }),
  })
  .strict();

export const commandSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('MANUAL_GREEN_REQUEST'),
      command_id: id,
      operator_id: id,
      phase_id: id.optional(),
      direction: direction.optional(),
      duration_s: z.number().int().min(5).max(3600).optional(),
    })
    .strict(),
  z.object({ type: z.literal('RETURN_TO_AUTOMATIC'), command_id: id, operator_id: id }).strict(),
]);

const phaseSchema = z.object({ id: z.string().regex(/^[A-Z0-9_]{1,16}$/), directions: z.array(direction).min(1).max(8) });

export const createJunctionSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/),
    name: z.string().trim().min(1).max(80),
    phases: z.array(phaseSchema).min(2).max(8).optional(),
    timing: z
      .object({
        minGreenMs: z.number().int().min(1000).max(600_000),
        maxGreenMs: z.number().int().min(5000).max(3_600_000),
        starvationMs: z.number().int().min(5000).max(3_600_000),
        controllerTimeoutMs: z.number().int().min(500).max(60_000),
      })
      .partial()
      .optional(),
  })
  .strict();

export const controllerAckSchema = z
  .object({
    junction_id: id,
    command_id: id.optional(),
    response: z.enum(['ACK', 'NACK', 'OFFLINE', 'MISMATCH', 'DELAYED_ACK']),
    delay_ms: z.number().int().min(0).max(60_000).optional(),
  })
  .strict();

export const controllerBehaviorSchema = z
  .object({
    junction_id: id,
    behavior: z.enum(CONTROLLER_BEHAVIORS),
    latency_ms: z.number().int().min(0).max(10_000).optional(),
    delay_ms: z.number().int().min(0).max(60_000).optional(),
  })
  .strict();

export const historyQuerySchema = z.object({
  type: z.string().optional(), // comma separated
  direction: z.string().optional(),
  mode: z.enum(['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED']).optional(),
  since: z.coerce.number().int().optional(),
  until: z.coerce.number().int().optional(),
  before_id: z.coerce.number().int().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

export type TelemetryBody = z.infer<typeof telemetrySchema>;

/** Same mapping for every transport (HTTP, MQTT) so they share validation and idempotency. */
export const toTelemetryInput = (e: TelemetryBody) => ({
  kind: 'TELEMETRY' as const,
  event: { eventId: e.event_id, junctionId: e.junction_id, direction: e.direction, type: e.type, vehicleId: e.vehicle_id, vehicleType: e.vehicle_type, sequenceNo: e.sequence_no, timestamp: e.timestamp },
});
