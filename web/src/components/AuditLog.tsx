import { useEffect, useState } from 'react';
import { api, type AuditRow } from '../api';

const MODES = ['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED'];

export function AuditLog({ junctionId, directions, version }: { junctionId: string; directions: string[]; version: number }) {
  const [rows, setRows] = useState<AuditRow[]>([]);
  const [type, setType] = useState('');
  const [direction, setDirection] = useState('');
  const [mode, setMode] = useState('');
  const [error, setError] = useState<string | null>(null);

  // refetch whenever the junction state version moves, debounced a little so bursts don't hammer it
  useEffect(() => {
    const t = setTimeout(() => {
      api
        .history(junctionId, { type, direction, mode, limit: 100 })
        .then((r) => {
          setRows(r.items);
          setError(null);
        })
        .catch((e) => setError(e.message));
    }, 250);
    return () => clearTimeout(t);
  }, [junctionId, type, direction, mode, version]);

  return (
    <div className="audit">
      <div className="audit-head">
        <h2>Audit log</h2>
        <input placeholder="type e.g. MANUAL" value={type} onChange={(e) => setType(e.target.value.toUpperCase())} />
        <select value={direction} onChange={(e) => setDirection(e.target.value)}>
          <option value="">all directions</option>
          {directions.map((d) => (
            <option key={d}>{d}</option>
          ))}
        </select>
        <select value={mode} onChange={(e) => setMode(e.target.value)}>
          <option value="">all modes</option>
          {MODES.map((m) => (
            <option key={m}>{m}</option>
          ))}
        </select>
      </div>
      {error && <div className="banner banner-error">{error}</div>}
      <div className="audit-rows">
        {rows.length === 0 && <p className="muted">No entries.</p>}
        {rows.map((r) => (
          <div key={r.id} className={`arow arow-${r.type.toLowerCase()}`}>
            <time>{new Date(r.ts).toLocaleTimeString()}</time>
            <b>{r.type}</b>
            <span>{r.direction ?? ''}</span>
            <span className="muted">{r.mode}</span>
            <code title={JSON.stringify(r.details, null, 2)}>{JSON.stringify(r.details)}</code>
          </div>
        ))}
      </div>
    </div>
  );
}
