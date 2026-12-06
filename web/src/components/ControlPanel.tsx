import { useEffect, useState } from 'react';
import { api, uid, VEHICLE_TYPES, type ApiError, type Snapshot, type VehicleType } from '../api';

type Run = (key: string, fn: () => Promise<unknown>, success?: string) => Promise<void>;
const BEHAVIORS = ['AUTO_ACK', 'MANUAL', 'NACK', 'OFFLINE', 'DELAYED_ACK', 'MISMATCH'];

export function ControlPanel({ snap, run, busy, disabled }: { snap: Snapshot; run: Run; busy: Record<string, boolean>; disabled: boolean }) {
  const jid = snap.config.id;
  const dirs = snap.config.phases.flatMap((p) => p.directions);
  const [vtype, setVtype] = useState<VehicleType>('TRUCK');
  const [operator, setOperator] = useState('op-1');
  const [duration, setDuration] = useState(30);
  const [behavior, setBehavior] = useState('AUTO_ACK');

  useEffect(() => {
    api.controllerSettings(jid).then((s) => setBehavior(s.behavior)).catch(() => {});
  }, [jid]);

  const arrive = (dir: string) => run(`arr-${dir}`, () => api.telemetry(jid, dir, 'VEHICLE_ARRIVED', uid(vtype.slice(0, 3).toLowerCase()), vtype));

  // clear the head of the queue for that approach
  const clear = (dir: string) => {
    const head = snap.state.queues[dir]?.[0];
    if (!head) return;
    run(`clr-${dir}`, () => api.telemetry(jid, dir, 'VEHICLE_CLEARED', head.vehicleId, head.vehicleType));
  };

  // Mixed burst fired at the same instant: truck + forklift + emergency, two operators asking for
  // conflicting manual greens, and a duplicate delivery. The per-junction mailbox serialises them;
  // the summary shows how each one was arbitrated.
  const stress = () =>
    run('stress', async () => {
      const [p1, p2] = snap.config.phases;
      const truck = api.telemetryBody(jid, dirs[0], 'VEHICLE_ARRIVED', uid('trk'), 'TRUCK');
      const labelled: [string, Promise<{ status: string; code?: string }>][] = [
        ['truck', api.sendTelemetry(truck)],
        ['truck (duplicate)', api.sendTelemetry(truck)],
        ['forklift', api.telemetry(jid, dirs[1 % dirs.length], 'VEHICLE_ARRIVED', uid('fl'), 'FORKLIFT')],
        ['emergency', api.telemetry(jid, p2.directions[0], 'VEHICLE_ARRIVED', uid('amb'), 'EMERGENCY')],
        [`manual ${p1.id} (op-A)`, api.manualGreen(jid, 'op-A', p1.id, 30)],
        [`manual ${p2.id} (op-B)`, api.manualGreen(jid, 'op-B', p2.id, 30)],
      ];
      const results = await Promise.allSettled(labelled.map(([, p]) => p));
      const lines = results.map((r, i) => {
        const label = labelled[i][0];
        if (r.status === 'fulfilled') return `${label}: ${r.value.status}${r.value.code ? ` (${r.value.code})` : ''}`;
        const err = r.reason as ApiError;
        return `${label}: rejected (${err.code})`;
      });
      return { status: 'summary', message: `Mixed burst → ${lines.join(' · ')}` };
    });

  // plain load burst: 30 concurrent arrivals, exact queue counts afterwards
  const load = () =>
    run('load', async () => {
      const reqs = Array.from({ length: 30 }, (_, i) => api.telemetry(jid, dirs[i % dirs.length], 'VEHICLE_ARRIVED', uid('load'), VEHICLE_TYPES[1 + (i % 3)]));
      const ok = (await Promise.allSettled(reqs)).filter((r) => r.status === 'fulfilled').length;
      return { status: 'summary', message: `Load burst: ${ok}/30 concurrent arrivals accepted` };
    });

  const off = disabled;
  return (
    <div className="controls">
      <h2>Traffic</h2>
      <div className="row">
        <label>
          Vehicle
          <select value={vtype} onChange={(e) => setVtype(e.target.value as VehicleType)}>
            {VEHICLE_TYPES.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
        </label>
      </div>
      <div className="dir-grid">
        {dirs.map((d) => (
          <div key={d} className="dir-ctl">
            <span>{d}</span>
            <button disabled={off || busy[`arr-${d}`]} onClick={() => arrive(d)}>
              + arrive
            </button>
            <button disabled={off || busy[`clr-${d}`] || !snap.state.queues[d]?.length} onClick={() => clear(d)}>
              clear
            </button>
          </div>
        ))}
      </div>
      <div className="row">
        <button className="wide" disabled={off || busy.stress} onClick={stress} title="Truck + forklift + emergency + two conflicting manual overrides + a duplicate, all at once">
          Concurrent stress test (mixed burst)
        </button>
        <button className="wide" disabled={off || busy.load} onClick={load}>
          Load burst (30 arrivals)
        </button>
      </div>

      <h2>Manual override</h2>
      <div className="row">
        <label>
          Operator
          <input value={operator} onChange={(e) => setOperator(e.target.value)} />
        </label>
        <label>
          Seconds
          <input type="number" min={5} max={300} value={duration} onChange={(e) => setDuration(Number(e.target.value))} />
        </label>
      </div>
      <div className="row">
        {snap.config.phases.map((p) => (
          <button key={p.id} disabled={off || busy[`man-${p.id}`]} onClick={() => run(`man-${p.id}`, () => api.manualGreen(jid, operator, p.id, duration), `Manual green requested for ${p.id}`)}>
            Green {p.id}
          </button>
        ))}
        <button disabled={off || busy.auto} onClick={() => run('auto', () => api.returnToAuto(jid, operator), 'Return to automatic requested')}>
          Return to auto
        </button>
      </div>

      <h2>Controller (simulated)</h2>
      <div className="row">
        <select
          value={behavior}
          disabled={off}
          onChange={(e) => {
            const b = e.target.value;
            setBehavior(b);
            run('beh', () => api.controllerBehavior(jid, b), `Controller behaviour: ${b}`);
          }}
        >
          {BEHAVIORS.map((b) => (
            <option key={b}>{b}</option>
          ))}
        </select>
      </div>
      {behavior === 'MANUAL' && (
        <div className="row">
          {(['ACK', 'NACK', 'OFFLINE', 'DELAYED_ACK', 'MISMATCH'] as const).map((r) => (
            <button key={r} disabled={off || (r !== 'OFFLINE' && !snap.state.controller.pending) || busy[`ack-${r}`]} onClick={() => run(`ack-${r}`, () => api.controllerAck(jid, r))}>
              {r}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
