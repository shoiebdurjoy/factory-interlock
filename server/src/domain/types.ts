/**
 * Domain types for the Bay Interlock engine.
 * This module (and everything in src/domain) has NO dependency on HTTP, databases or timers,
 * so the whole state machine can be unit/property tested with a fake clock.
 */

export type Direction = string; // e.g. "NORTH"; each junction defines its own
export type SignalColor = 'GREEN' | 'YELLOW' | 'RED';
export type ActualColor = SignalColor | 'UNKNOWN';
export type Signals = Record<Direction, SignalColor>;
export type ActualSignals = Record<Direction, ActualColor>;

export const VEHICLE_TYPES = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'] as const;
export type VehicleType = (typeof VEHICLE_TYPES)[number];

/** Static priority used by the scheduler (EMERGENCY is handled by pre-emption, not scoring). */
export const VEHICLE_PRIORITY: Record<VehicleType, number> = {
  EMERGENCY: 10,
  TRUCK: 3,
  FORKLIFT: 2,
  EMPLOYEE_VEHICLE: 1,
};

export type Mode = 'AUTOMATIC' | 'MANUAL' | 'EMERGENCY' | 'DEGRADED';
export type Stage = 'GREEN' | 'YELLOW' | 'ALL_RED';

/** A phase is a set of non-conflicting directions that may be GREEN together (e.g. NORTH+SOUTH). */
export interface Phase {
  id: string;
  directions: Direction[];
}

export interface Timing {
  yellowMs: number; // mandatory clearance (spec: 5s)
  allRedMs: number; // mandatory all-red (spec: 2s)
  minGreenMs: number;
  maxGreenMs: number;
  controllerTimeoutMs: number; // command not ACKed within this => DEGRADED
  controllerRetryMs: number; // resend interval while DEGRADED
  starvationMs: number; // oldest vehicle waiting longer than this => starvation boost
  manualDefaultMs: number;
  manualMaxMs: number;
  emergencyMaxHoldMs?: number; // an emergency that never reports CLEARED is dropped after this
}

export interface Weights {
  queue: number;
  priority: number;
  waitPerSecond: number;
  starvation: number;
  hysteresis: number;
}

export interface JunctionConfig {
  id: string;
  name: string;
  phases: Phase[];
  timing: Timing;
  weights: Weights;
}

export interface QueuedVehicle {
  vehicleId: string;
  vehicleType: VehicleType;
  eventId: string;
  arrivedAt: number; // server receive time (ms), used for wait-time scoring
  eventTimestamp: string; // client-reported timestamp, kept for audit
}

export interface VehicleRecord {
  seq: number;
  status: 'ARRIVED' | 'CLEARED';
  direction: Direction;
  updatedAt: number;
}

export interface PendingCommand {
  commandId: string;
  signals: Signals;
  sentAt: number;
}

export interface ControllerState {
  status: 'ONLINE' | 'OFFLINE' | 'UNKNOWN';
  pending: PendingCommand | null;
  commandSeq: number;
  lastSentAt: number;
  lastResponseAt: number | null;
}

export interface ManualOverride {
  phaseId: string;
  operatorId: string;
  commandId: string;
  startedAt: number;
  expiresAt: number;
}

export interface EmergencyInfo {
  vehicleId: string;
  direction: Direction;
  phaseId: string;
}

export interface JunctionState {
  mode: Mode;
  stage: Stage;
  /** Phase that is GREEN (stage GREEN), clearing (YELLOW) or last served (ALL_RED). */
  activePhase: string | null;
  /** Where we intend to go next (display only; recomputed at ALL_RED exit). */
  nextPhase: string | null;
  stageStartedAt: number;
  /** When the controller confirmed the lamps for the current YELLOW/ALL_RED stage. Safety timers run from here. */
  stageConfirmedAt?: number | null;
  greenStartedAt: number;
  createdAt: number;
  /** When each phase's last green ended. Waiting is measured from here, not from arrival. */
  lastGreenEndedAt: Record<string, number>;
  queues: Record<Direction, QueuedVehicle[]>;
  vehicles: Record<string, VehicleRecord>;
  desiredSignals: Signals;
  actualSignals: ActualSignals;
  controller: ControllerState;
  manual: ManualOverride | null;
  emergency: EmergencyInfo | null;
  degradedReason: string | null;
}

// ---------- Engine inputs ----------

export interface TelemetryEvent {
  eventId: string;
  junctionId: string;
  direction: Direction;
  type: 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED';
  vehicleId: string;
  vehicleType: VehicleType;
  sequenceNo: number;
  timestamp: string;
}

export type OperatorCommand =
  | {
      type: 'MANUAL_GREEN_REQUEST';
      commandId: string;
      operatorId: string;
      phaseId?: string;
      direction?: Direction;
      durationS?: number;
    }
  | { type: 'RETURN_TO_AUTOMATIC'; commandId: string; operatorId: string };

export type ControllerResult = 'ACK' | 'NACK' | 'OFFLINE' | 'MISMATCH';

export interface ControllerResponse {
  commandId: string | null;
  result: ControllerResult;
  reportedSignals?: ActualSignals;
}

export type EngineInput =
  | { kind: 'TELEMETRY'; event: TelemetryEvent }
  | { kind: 'COMMAND'; command: OperatorCommand }
  | { kind: 'CONTROLLER_RESPONSE'; response: ControllerResponse }
  | { kind: 'TICK' }
  | { kind: 'RECOVER' };

// ---------- Engine outputs ----------

export interface SendSignalsEffect {
  type: 'SEND_SIGNALS';
  junctionId: string;
  commandId: string;
  signals: Signals;
}
export type Effect = SendSignalsEffect;

export interface AuditDraft {
  ts: number;
  type: string;
  direction: Direction | null;
  mode: Mode;
  details: Record<string, unknown>;
}

export interface Outcome {
  status: 'ACCEPTED' | 'IGNORED' | 'REJECTED';
  code?: string;
  message?: string;
}

export interface EngineResult {
  state: JunctionState;
  effects: Effect[];
  audit: AuditDraft[];
  outcome: Outcome;
}

export class SafetyViolation extends Error {
  constructor(message: string) {
    super(`SAFETY VIOLATION: ${message}`);
    this.name = 'SafetyViolation';
  }
}
