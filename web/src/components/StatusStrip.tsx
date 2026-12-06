import type { Snapshot } from '../api';
import { useNow, type Link } from '../useJunction';

const fmt = (ms: number) => `${(Math.max(0, ms) / 1000).toFixed(1)}s`;

export function StatusStrip({ snap, link, serverNow }: { snap: Snapshot; link: Link; serverNow: () => number }) {
  useNow(200);
  const { state, config } = snap;
  const now = serverNow();
  const stageLen = state.stage === 'YELLOW' ? config.timing.yellowMs : state.stage === 'ALL_RED' ? config.timing.allRedMs : null;
  // yellow / all-red are timed from the controller's confirmation, so the countdown starts there too
  // (a fail-safe yellow runs from command time: we don't wait on a controller we don't trust)
  const confirmedAt = state.stageConfirmedAt ?? (state.degradedReason && state.stage === 'YELLOW' ? state.stageStartedAt : null);
  const elapsed = now - (stageLen != null ? (confirmedAt ?? now) : state.stageStartedAt);
  const waitingConfirm = stageLen != null && confirmedAt === null;

  return (
    <div className="status">
      <div className={`mode mode-${state.mode.toLowerCase()}`}>
        <span className="label">Mode</span>
        <strong>{state.mode}</strong>
        {state.degradedReason && <em>{state.degradedReason.replaceAll('_', ' ').toLowerCase()}</em>}
        {state.emergency && <em>pre-empting for {state.emergency.vehicleId} ({state.emergency.direction})</em>}
        {state.manual && state.mode === 'MANUAL' && (
          <em>
            {state.manual.phaseId} held by {state.manual.operatorId} · {fmt(state.manual.expiresAt - now)} left
          </em>
        )}
      </div>
      <div className="cell">
        <span className="label">Stage</span>
        <strong className={`stage stage-${state.stage.toLowerCase()}`}>{state.stage.replace('_', ' ')}</strong>
        <em>
          {stageLen != null ? (waitingConfirm ? 'waiting for controller confirm' : `${fmt(stageLen - elapsed)} left`) : `green ${fmt(elapsed)}`}
          {state.activePhase && ` · phase ${state.activePhase}`}
          {state.nextPhase && state.stage !== 'GREEN' && ` → ${state.nextPhase}`}
        </em>
      </div>
      <div className="cell">
        <span className="label">Controller</span>
        <strong className={`ctl ctl-${state.controller.status.toLowerCase()}`}>{state.controller.status}</strong>
        <em>{state.controller.pending ? `awaiting ack · ${fmt(now - state.controller.pending.sentAt)}` : 'in sync'}</em>
      </div>
      <div className="cell">
        <span className="label">Link</span>
        <strong className={`link link-${link}`}>{link === 'live' ? 'LIVE' : link.toUpperCase()}</strong>
        <em>v{snap.version}</em>
      </div>
    </div>
  );
}
