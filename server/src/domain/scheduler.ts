import type { JunctionConfig, JunctionState } from './types.js';
import { VEHICLE_PRIORITY } from './types.js';

export interface PhaseScore {
  phaseId: string;
  queue: number;
  maxPriority: number;
  oldestWaitS: number;
  starving: boolean;
  demand: boolean;
  score: number;
}

/**
 * score(P) = Wq * queueSize(P)
 *          + Wp * maxPriority(P)
 *          + Ww * waitSeconds(P)
 *          + (waitSeconds(P) > starvation ? Ws : 0)
 *
 * waitSeconds(P) = now - max(oldest arrival in P, end of P's last green). A phase that is currently
 * GREEN is being served, so it is never "starving" (otherwise unserved queues would let the green
 * phase boost itself forever — a bug the property tests caught).
 * Deterministic: pure function of (state, config, now). Ties go to the earlier phase in config.
 */
export function scorePhases(s: JunctionState, cfg: JunctionConfig, now: number): PhaseScore[] {
  const w = cfg.weights;
  return cfg.phases.map((p) => {
    const vehicles = p.directions.flatMap((d) => s.queues[d] ?? []);
    const queue = vehicles.length;
    const maxPriority = vehicles.reduce((m, v) => Math.max(m, VEHICLE_PRIORITY[v.vehicleType]), 0);
    const oldest = vehicles.reduce((m, v) => Math.min(m, v.arrivedAt), Number.POSITIVE_INFINITY);
    const servingNow = s.stage === 'GREEN' && s.activePhase === p.id;
    const waitingSince = Math.max(oldest, s.lastGreenEndedAt?.[p.id] ?? 0);
    const oldestWaitMs = queue && !servingNow ? Math.max(0, now - waitingSince) : 0;
    const starving = queue > 0 && !servingNow && oldestWaitMs > cfg.timing.starvationMs;
    const score =
      w.queue * queue +
      w.priority * maxPriority +
      w.waitPerSecond * (oldestWaitMs / 1000) +
      (starving ? w.starvation : 0);
    return {
      phaseId: p.id,
      queue,
      maxPriority,
      oldestWaitS: Math.round(oldestWaitMs / 100) / 10,
      starving,
      demand: queue > 0,
      score: Math.round(score * 100) / 100,
    };
  });
}

function best(scores: PhaseScore[]): PhaseScore | null {
  let top: PhaseScore | null = null;
  for (const sc of scores) if (sc.demand && (!top || sc.score > top.score)) top = sc;
  return top; // strict ">" keeps the earlier phase on ties => deterministic
}

/** Which phase should get GREEN when leaving ALL_RED in AUTOMATIC mode (null = rest in all-red). */
export function pickFromAllRed(s: JunctionState, cfg: JunctionConfig, now: number): string | null {
  return best(scorePhases(s, cfg, now))?.phaseId ?? null;
}

/**
 * While a phase is GREEN in AUTOMATIC mode: keep it, or name the phase to switch to.
 * Rules (in order): min green is always honoured; switch when max green is exceeded and someone waits;
 * switch when the green phase has no demand; otherwise switch only if another phase beats the
 * current one by more than the hysteresis margin (prevents flapping).
 */
export function decideWhileGreen(s: JunctionState, cfg: JunctionConfig, now: number): string | null {
  const current = s.activePhase;
  const scores = scorePhases(s, cfg, now);
  const others = scores.filter((p) => p.phaseId !== current && p.demand);
  if (others.length === 0) return current;
  const elapsed = now - s.greenStartedAt;
  if (elapsed < cfg.timing.minGreenMs) return current;
  const challenger = best(others)!;
  if (elapsed >= cfg.timing.maxGreenMs) return challenger.phaseId;
  const cur = scores.find((p) => p.phaseId === current);
  if (!cur || !cur.demand) return challenger.phaseId;
  if (challenger.score > cur.score + cfg.weights.hysteresis) return challenger.phaseId;
  return current;
}
