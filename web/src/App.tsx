import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, type JunctionSummary } from './api';
import { AuditLog } from './components/AuditLog';
import { ControlPanel } from './components/ControlPanel';
import { Intersection } from './components/Intersection';
import { JunctionBar } from './components/JunctionBar';
import { StatusStrip } from './components/StatusStrip';
import { useJunction } from './useJunction';

export interface Notice {
  kind: 'error' | 'info';
  text: string;
}

export function App() {
  const [junctions, setJunctions] = useState<JunctionSummary[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const { snap, link, serverNow } = useJunction(selected);

  const refreshJunctions = useCallback(async () => {
    try {
      const list = await api.listJunctions();
      setJunctions(list);
      setSelected((cur) => cur ?? list[0]?.id ?? null);
    } catch (e) {
      setNotice({ kind: 'error', text: (e as Error).message });
    }
  }, []);

  useEffect(() => {
    refreshJunctions();
  }, [refreshJunctions]);

  // keep the mode shown in the junction selector current
  const mode = snap?.state.mode;
  useEffect(() => {
    if (mode) refreshJunctions();
  }, [mode, refreshJunctions]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), notice.kind === 'error' || notice.text.length > 80 ? 9000 : 3500);
    return () => clearTimeout(t);
  }, [notice]);

  /** Wrap every operator action: disables its button while in flight and surfaces rejections. */
  const run = useCallback(async (key: string, fn: () => Promise<unknown>, success?: string) => {
    setBusy((b) => ({ ...b, [key]: true }));
    try {
      const res = (await fn()) as { status?: string; code?: string; message?: string } | undefined;
      if (res?.status === 'ignored') setNotice({ kind: 'info', text: `Ignored: ${res.code}` });
      else if (res?.status === 'duplicate') setNotice({ kind: 'info', text: 'Duplicate request — already applied' });
      else if (res?.status === 'summary' && res.message) setNotice({ kind: 'info', text: res.message });
      else if (success) setNotice({ kind: 'info', text: success });
    } catch (e) {
      const err = e as ApiError;
      setNotice({ kind: 'error', text: err.code && err.code !== 'ERROR' ? `${err.code} — ${err.message}` : err.message });
    } finally {
      setBusy((b) => ({ ...b, [key]: false }));
    }
  }, []);

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden>
            ◧
          </span>
          <div>
            <h1>Bay Interlock</h1>
            <p>Factory floor traffic · operator console</p>
          </div>
        </div>
        <JunctionBar junctions={junctions} selected={selected} onSelect={setSelected} onCreated={async (id) => { await refreshJunctions(); setSelected(id); }} run={run} />
      </header>

      {link === 'offline' && <div className="banner banner-error">Backend offline — retrying. Controls are disabled until the connection is back.</div>}
      {notice && (
        <div className={`banner ${notice.kind === 'error' ? 'banner-error' : 'banner-info'}`} role="status">
          {notice.text}
          <button className="banner-x" onClick={() => setNotice(null)} aria-label="Dismiss">
            ×
          </button>
        </div>
      )}

      {!snap ? (
        <div className="loading">{selected ? 'Connecting to junction…' : 'Loading junctions…'}</div>
      ) : (
        <main className="grid">
          <section className="panel panel-live">
            <StatusStrip snap={snap} link={link} serverNow={serverNow} />
            <Intersection snap={snap} />
          </section>
          <section className="panel panel-controls">
            <ControlPanel snap={snap} run={run} busy={busy} disabled={link === 'offline'} />
          </section>
          <section className="panel panel-audit">
            <AuditLog junctionId={snap.config.id} directions={snap.config.phases.flatMap((p) => p.directions)} version={snap.version} />
          </section>
        </main>
      )}
    </div>
  );
}
