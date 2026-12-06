// Thin typed client for the interlock API.

export type Color = 'GREEN' | 'YELLOW' | 'RED';
export type Actual = Color | 'UNKNOWN';
export type Mode = 'AUTOMATIC' | 'MANUAL' | 'EMERGENCY' | 'DEGRADED';
export type VehicleType = 'EMERGENCY' | 'TRUCK' | 'FORKLIFT' | 'EMPLOYEE_VEHICLE';
export const VEHICLE_TYPES: VehicleType[] = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'];

export interface Phase {
  id: string;
  directions: string[];
}

export interface Snapshot {
  version: number;
  serverTime: number;
  config: { id: string; name: string; phases: Phase[]; timing: Record<string, number> };
  state: {
    mode: Mode;
    stage: 'GREEN' | 'YELLOW' | 'ALL_RED';
    activePhase: string | null;
    nextPhase: string | null;
    stageStartedAt: number;
    stageConfirmedAt?: number | null;
    queues: Record<string, { vehicleId: string; vehicleType: VehicleType; arrivedAt: number }[]>;
    desiredSignals: Record<string, Color>;
    actualSignals: Record<string, Actual>;
    controller: { status: 'ONLINE' | 'OFFLINE' | 'UNKNOWN'; pending: { commandId: string; sentAt: number } | null };
    manual: { phaseId: string; operatorId: string; expiresAt: number } | null;
    emergency: { vehicleId: string; direction: string; phaseId: string } | null;
    degradedReason: string | null;
  };
  derived: {
    stageElapsedMs: number;
    stageRemainingMs: number | null;
    greenElapsedMs: number | null;
    manualRemainingMs: number | null;
    queueTotal: number;
    phaseScores: { phaseId: string; queue: number; score: number; starving: boolean; oldestWaitS: number }[];
  };
}

export interface JunctionSummary {
  id: string;
  name: string;
  mode: Mode;
  stage: string;
}

export interface AuditRow {
  id: number;
  ts: number;
  type: string;
  direction: string | null;
  mode: Mode;
  details: Record<string, unknown>;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, { ...init, headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) } });
  } catch {
    throw new ApiError(0, 'OFFLINE', 'Backend is unreachable');
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const issues = Array.isArray(body.issues) ? `: ${body.issues.map((i: { path: string; message: string }) => `${i.path} ${i.message}`).join('; ')}` : '';
    throw new ApiError(res.status, body.code ?? body.error ?? 'ERROR', (body.message ?? body.error ?? `HTTP ${res.status}`) + issues);
  }
  return body as T;
}

const post = <T>(path: string, body: unknown) => request<T>(path, { method: 'POST', body: JSON.stringify(body) });

let counter = 0;
export const uid = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${(counter++).toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

// Per-vehicle sequence numbers. Seeded from the clock so a "clear" after a page reload (or for a vehicle
// that arrived via MQTT/curl) is still newer than what the server has seen.
const seqByVehicle = new Map<string, number>();
const nextSeq = (vehicleId: string) => {
  const n = Math.max((seqByVehicle.get(vehicleId) ?? 0) + 1, Date.now());
  seqByVehicle.set(vehicleId, n);
  return n;
};

type TelemetryType = 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED';

export const api = {
  listJunctions: () => request<JunctionSummary[]>('/api/junctions'),
  snapshot: (id: string) => request<Snapshot>(`/api/junctions/${id}`),
  createJunction: (body: { id: string; name: string; phases?: Phase[] }) => post<Snapshot>('/api/junctions', body),
  history: (id: string, q: { type?: string; direction?: string; mode?: string; limit?: number }) => {
    const p = new URLSearchParams();
    Object.entries(q).forEach(([k, v]) => v !== undefined && v !== '' && p.set(k, String(v)));
    return request<{ items: AuditRow[] }>(`/api/junctions/${id}/history?${p}`);
  },
  telemetry: (junctionId: string, direction: string, type: TelemetryType, vehicleId: string, vehicleType: VehicleType) =>
    api.sendTelemetry(api.telemetryBody(junctionId, direction, type, vehicleId, vehicleType)),
  sendTelemetry: (body: Record<string, unknown>) => post<{ status: string; code?: string }>('/api/telemetry/events', body),
  telemetryBody: (junctionId: string, direction: string, type: TelemetryType, vehicleId: string, vehicleType: VehicleType) => ({
    event_id: uid('evt'),
    junction_id: junctionId,
    direction,
    type,
    vehicle_id: vehicleId,
    vehicle_type: vehicleType,
    sequence_no: nextSeq(vehicleId),
    timestamp: new Date().toISOString(),
  }),
  manualGreen: (junctionId: string, operatorId: string, phaseId: string, durationS: number) =>
    post<{ status: string }>(`/api/junctions/${junctionId}/commands`, { type: 'MANUAL_GREEN_REQUEST', command_id: uid('cmd'), operator_id: operatorId, phase_id: phaseId, duration_s: durationS }),
  returnToAuto: (junctionId: string, operatorId: string) =>
    post<{ status: string }>(`/api/junctions/${junctionId}/commands`, { type: 'RETURN_TO_AUTOMATIC', command_id: uid('cmd'), operator_id: operatorId }),
  controllerAck: (junctionId: string, response: 'ACK' | 'NACK' | 'OFFLINE' | 'MISMATCH' | 'DELAYED_ACK') =>
    post<{ status: string }>('/api/controller/ack', { junction_id: junctionId, response }),
  controllerBehavior: (junctionId: string, behavior: string) =>
    request<{ behavior: string }>('/api/controller/behavior', { method: 'PUT', body: JSON.stringify({ junction_id: junctionId, behavior }) }),
  controllerSettings: (junctionId: string) => request<{ behavior: string }>(`/api/controller/${junctionId}`),
};
