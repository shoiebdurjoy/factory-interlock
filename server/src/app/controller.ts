import type { ActualSignals, ControllerResponse, SendSignalsEffect } from '../domain/types.js';

// The engine only talks to this interface. A real plant would implement it over Modbus/OPC-UA/MQTT;
// here it is simulated so faults can be injected from the console.
export interface ControllerAdapter {
  send(cmd: SendSignalsEffect): void;
  onResponse(handler: (junctionId: string, response: ControllerResponse) => void): void;
}

export const CONTROLLER_BEHAVIORS = ['AUTO_ACK', 'MANUAL', 'NACK', 'OFFLINE', 'DELAYED_ACK', 'MISMATCH'] as const;
export type ControllerBehavior = (typeof CONTROLLER_BEHAVIORS)[number];

interface Settings {
  behavior: ControllerBehavior;
  latencyMs: number;
  delayMs: number;
}

export class SimulatedController implements ControllerAdapter {
  private settings = new Map<string, Settings>();
  private handler: (junctionId: string, response: ControllerResponse) => void = () => {};
  private timers = new Set<NodeJS.Timeout>();

  constructor(private defaults: Settings = { behavior: 'AUTO_ACK', latencyMs: 250, delayMs: 4_000 }) {}

  onResponse(handler: (junctionId: string, response: ControllerResponse) => void) {
    this.handler = handler;
  }

  getSettings(junctionId: string): Settings {
    return this.settings.get(junctionId) ?? { ...this.defaults };
  }

  setBehavior(junctionId: string, patch: Partial<Settings>) {
    this.settings.set(junctionId, { ...this.getSettings(junctionId), ...patch });
    return this.getSettings(junctionId);
  }

  send(cmd: SendSignalsEffect) {
    const s = this.getSettings(cmd.junctionId);
    const reply = (result: ControllerResponse['result'], ms = s.latencyMs, reportedSignals?: ActualSignals) =>
      this.later(ms, cmd.junctionId, { commandId: cmd.commandId, result, reportedSignals });
    switch (s.behavior) {
      case 'AUTO_ACK':
        return reply('ACK');
      case 'DELAYED_ACK':
        return reply('ACK', s.delayMs); // longer than the engine timeout => arrives stale
      case 'NACK':
        return reply('NACK');
      case 'OFFLINE':
        return reply('OFFLINE');
      case 'MISMATCH':
        return reply('MISMATCH', s.latencyMs, stuckLamp(cmd));
      case 'MANUAL':
        return; // waits for POST /api/controller/ack
    }
  }

  respondManually(junctionId: string, response: ControllerResponse, delayMs = 0) {
    if (delayMs > 0) this.later(delayMs, junctionId, response);
    else this.handler(junctionId, response);
  }

  dispose() {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  private later(ms: number, junctionId: string, response: ControllerResponse) {
    const t = setTimeout(() => {
      this.timers.delete(t);
      this.handler(junctionId, response);
    }, ms);
    this.timers.add(t);
  }
}

// a lamp that did not follow the command
function stuckLamp(cmd: SendSignalsEffect): ActualSignals {
  const dirs = Object.keys(cmd.signals);
  if (dirs.some((d) => cmd.signals[d] !== 'RED')) return Object.fromEntries(dirs.map((d) => [d, 'RED']));
  return Object.fromEntries(dirs.map((d, i) => [d, i === 0 ? 'GREEN' : 'RED']));
}
