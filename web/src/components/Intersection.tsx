import type { Actual, Color, Snapshot, VehicleType } from '../api';

const GLYPH: Record<VehicleType, string> = { EMERGENCY: '✚', TRUCK: '▮', FORKLIFT: '◆', EMPLOYEE_VEHICLE: '●' };
const CROSS = ['NORTH', 'SOUTH', 'EAST', 'WEST'];

function Lamp({ color, kind }: { color: Color | Actual; kind: 'desired' | 'actual' }) {
  return <span className={`lamp lamp-${kind} lamp-${color.toLowerCase()}`} title={`${kind}: ${color}`} />;
}

function Approach({ dir, snap }: { dir: string; snap: Snapshot }) {
  const desired = snap.state.desiredSignals[dir];
  const actual = snap.state.actualSignals[dir];
  const queue = snap.state.queues[dir] ?? [];
  const diverged = actual !== 'UNKNOWN' && desired !== actual;
  return (
    <div className={`approach approach-${dir.toLowerCase()} ${diverged ? 'diverged' : ''}`}>
      <div className="approach-head">
        <span className="dir">{dir}</span>
        <span className="lamps">
          <Lamp color={desired} kind="desired" />
          <Lamp color={actual} kind="actual" />
        </span>
      </div>
      <div className="queue" aria-label={`${queue.length} vehicles waiting`}>
        <span className="qcount">{queue.length}</span>
        <span className="chips">
          {queue.slice(0, 10).map((v) => (
            <span key={v.vehicleId} className={`chip chip-${v.vehicleType.toLowerCase()}`} title={`${v.vehicleType} ${v.vehicleId}`}>
              {GLYPH[v.vehicleType]}
            </span>
          ))}
          {queue.length > 10 && <span className="chip more">+{queue.length - 10}</span>}
        </span>
      </div>
    </div>
  );
}

export function Intersection({ snap }: { snap: Snapshot }) {
  const dirs = snap.config.phases.flatMap((p) => p.directions);
  const isCross = dirs.length === 4 && CROSS.every((d) => dirs.includes(d));
  const active = snap.state.activePhase;

  return (
    <div className="intersection-wrap">
      {isCross ? (
        <div className={`cross stage-bg-${snap.state.stage.toLowerCase()}`}>
          <div className="road road-v" />
          <div className="road road-h" />
          <div className="box">
            <span>{snap.config.id}</span>
          </div>
          {CROSS.map((d) => (
            <Approach key={d} dir={d} snap={snap} />
          ))}
        </div>
      ) : (
        <div className="approach-grid">
          {dirs.map((d) => (
            <Approach key={d} dir={d} snap={snap} />
          ))}
        </div>
      )}
      <div className="legend">
        <span>
          <Lamp color="GREEN" kind="desired" /> desired (commanded)
        </span>
        <span>
          <Lamp color="GREEN" kind="actual" /> actual (controller ACK)
        </span>
        <span className="legend-glyphs">✚ emergency ▮ truck ◆ forklift ● employee</span>
      </div>
      <div className="phases">
        {snap.derived.phaseScores.map((p) => (
          <div key={p.phaseId} className={`phase ${p.phaseId === active && snap.state.stage === 'GREEN' ? 'phase-on' : ''}`}>
            <strong>{p.phaseId}</strong>
            <span>{snap.config.phases.find((x) => x.id === p.phaseId)?.directions.join(' + ')}</span>
            <span className="score">
              score {p.score}
              {p.starving && <b className="starve"> starving</b>}
            </span>
            <span className="wait">
              q {p.queue} · wait {p.oldestWaitS}s
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
