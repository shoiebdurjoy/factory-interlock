import type { JunctionConfig, Phase, Timing, Weights } from './types.js';

export const DEFAULT_TIMING: Timing = {
  yellowMs: 5_000,
  allRedMs: 2_000,
  minGreenMs: 8_000,
  maxGreenMs: 40_000,
  controllerTimeoutMs: 2_500,
  controllerRetryMs: 3_000,
  starvationMs: 60_000,
  manualDefaultMs: 60_000,
  manualMaxMs: 300_000,
  emergencyMaxHoldMs: 120_000,
};

export const DEFAULT_WEIGHTS: Weights = {
  queue: 1,
  priority: 2,
  waitPerSecond: 0.2,
  starvation: 50,
  hysteresis: 2,
};

export const DEFAULT_PHASES: Phase[] = [
  { id: 'NS', directions: ['NORTH', 'SOUTH'] },
  { id: 'EW', directions: ['EAST', 'WEST'] },
];

export function buildConfig(input: {
  id: string;
  name: string;
  phases?: Phase[];
  timing?: Partial<Timing>;
  weights?: Partial<Weights>;
}): JunctionConfig {
  const phases = input.phases ?? DEFAULT_PHASES;
  validatePhases(phases);
  const timing = { ...DEFAULT_TIMING, ...(input.timing ?? {}) };
  // The clearance sequence is a hard safety invariant: never allow it to be configured shorter than spec.
  timing.yellowMs = Math.max(timing.yellowMs, DEFAULT_TIMING.yellowMs);
  timing.allRedMs = Math.max(timing.allRedMs, DEFAULT_TIMING.allRedMs);
  if (timing.minGreenMs > timing.maxGreenMs) throw new Error('minGreenMs must not exceed maxGreenMs');
  return {
    id: input.id,
    name: input.name,
    phases: phases.map((p) => ({ id: p.id, directions: [...p.directions] })),
    timing,
    weights: { ...DEFAULT_WEIGHTS, ...(input.weights ?? {}) },
  };
}

export function validatePhases(phases: Phase[]): void {
  if (phases.length < 2) throw new Error('A junction needs at least two phases');
  const seenPhase = new Set<string>();
  const seenDir = new Set<string>();
  for (const p of phases) {
    if (seenPhase.has(p.id)) throw new Error(`Duplicate phase id ${p.id}`);
    seenPhase.add(p.id);
    if (p.directions.length === 0) throw new Error(`Phase ${p.id} has no directions`);
    for (const d of p.directions) {
      // Each direction belongs to exactly one phase, so "different phase" == "conflicting".
      if (seenDir.has(d)) throw new Error(`Direction ${d} appears in more than one phase`);
      seenDir.add(d);
    }
  }
}

export function allDirections(cfg: JunctionConfig): string[] {
  return cfg.phases.flatMap((p) => p.directions);
}

export function phaseOfDirection(cfg: JunctionConfig, direction: string): string | null {
  return cfg.phases.find((p) => p.directions.includes(direction))?.id ?? null;
}
