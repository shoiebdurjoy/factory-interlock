import { useEffect, useState } from 'react';
import { api, uid, VEHICLE_TYPES, type Snapshot, type VehicleType } from '../api';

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

  // fire a burst of concurrent arrivals to show the per-junction mailbox serialises them
  const stress = () =>
    run(
      'stress',
      async () => {
        const reqs = Array.from({ length: 30 }, (_, i) => {
          const d = dirs[i % dirs.length];
          const t = VEHICLE_TYPES[1 + (i % 3)];
          return api.telemetry(jid, d, 'VEHICLE_ARRIVED', uid('stress'), t);
        });
        const res = await Promise.allSettled(reqs);
        const ok = res.filter((r) => r.status === 'fulfilled').length;
        if (ok < 30) throw new Error(`Stress burst: only ${ok}/30 requests succeeded`);
      },
      'Stress burst: 30/30 concurrent arrivals accepted',
    );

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
      <button className="wide" disabled={off || busy.stress} onClick={stress}>
        Concurrent stress test (30 events)
      </button>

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
            <button key={r} disabled={off || !snap.state.controller.pending || busy[`ack-${r}`]} onClick={() => run(`ack-${r}`, () => api.controllerAck(jid, r))}>
              {r}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
