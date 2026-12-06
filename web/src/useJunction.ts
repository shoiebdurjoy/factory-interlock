import { useEffect, useRef, useState } from 'react';
import { api, type Snapshot } from './api';

export type Link = 'connecting' | 'live' | 'polling' | 'offline';

/**
 * Live junction state. Prefers SSE; if the stream drops it falls back to polling every second
 * and keeps trying to re-open the stream. Clock offset to the server is tracked so countdowns
 * render correctly even if the operator's PC clock is off.
 */
export function useJunction(junctionId: string | null) {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [link, setLink] = useState<Link>('connecting');
  const offset = useRef(0);

  useEffect(() => {
    if (!junctionId) return;
    let closed = false;
    let es: EventSource | null = null;
    let poll: number | undefined;
    let retry: number | undefined;
    setSnap(null);
    setLink('connecting');

    const accept = (s: Snapshot) => {
      offset.current = s.serverTime - Date.now();
      setSnap(s);
    };

    const startPolling = () => {
      if (poll) return;
      poll = window.setInterval(async () => {
        try {
          accept(await api.snapshot(junctionId));
          setLink('polling');
        } catch {
          setLink('offline');
        }
      }, 1000);
    };

    const open = () => {
      if (closed) return;
      es = new EventSource(`/api/junctions/${junctionId}/stream`);
      es.addEventListener('snapshot', (e) => {
        accept(JSON.parse((e as MessageEvent).data));
        setLink('live');
        if (poll) {
          clearInterval(poll);
          poll = undefined;
        }
      });
      es.onerror = () => {
        es?.close();
        startPolling();
        retry = window.setTimeout(open, 3000);
      };
    };
    open();

    return () => {
      closed = true;
      es?.close();
      clearInterval(poll);
      clearTimeout(retry);
    };
  }, [junctionId]);

  return { snap, link, serverNow: () => Date.now() + offset.current };
}

/** Re-render on an interval (for countdowns). */
export function useNow(ms = 250) {
  const [, force] = useState(0);
  useEffect(() => {
    const t = setInterval(() => force((n) => n + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
}
