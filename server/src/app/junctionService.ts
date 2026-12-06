import { EventEmitter } from 'node:events';
import { buildConfig } from '../domain/config.js';
import { createInitialState, process } from '../domain/engine.js';
import { scorePhases } from '../domain/scheduler.js';
import type { EngineInput, JunctionConfig, JunctionState, Outcome, Phase, Timing, Weights } from '../domain/types.js';
import type { HistoryFilter, Store } from '../persistence/store.js';
import type { ControllerAdapter } from './controller.js';

interface Entry {
  config: JunctionConfig;
  state: JunctionState;
  version: number;
  mailbox: Promise<unknown>;
}

export interface SubmitResult {
  outcome: Outcome;
  duplicate: boolean;
}

export class NotFoundError extends Error {}
export class ConflictError extends Error {}
export class InvalidConfigError extends Error {}

/**
 * Application layer: owns one serial mailbox per junction (actor style).
 *
 * Every input for a junction — telemetry, operator commands, controller responses and timer ticks —
 * is chained onto that junction's mailbox, so they are applied strictly one after another. The engine
 * call + DB commit inside a turn is synchronous, so no other input can interleave with it. On top of
 * that the DB update is a compare-and-swap on `version`, which would catch a second writer process.
 * Different junctions never block each other.
 */
export class JunctionService extends EventEmitter {
  private entries = new Map<string, Entry>();
  private ticker: NodeJS.Timeout | null = null;

  constructor(
    private store: Store,
    private controller: ControllerAdapter,
    private clock: () => number = Date.now,
  ) {
    super();
    this.setMaxListeners(0); // one 'change' listener per open dashboard (SSE), removed on disconnect
    this.controller.onResponse((junctionId, response) => {
      void this.submit(junctionId, { kind: 'CONTROLLER_RESPONSE', response }).catch((err) => this.emit('error', err));
    });
  }

  /** Load persisted junctions and run crash recovery on each; create Junction A on first boot. */
  async bootstrap() {
    for (const j of this.store.loadAll()) {
      this.entries.set(j.config.id, { config: j.config, state: j.state, version: j.version, mailbox: Promise.resolve() });
    }
    for (const id of this.entries.keys()) await this.submit(id, { kind: 'RECOVER' });
    if (this.entries.size === 0) this.createJunction({ id: 'A', name: 'Junction A' });
  }

  start(tickMs = 200) {
    this.ticker = setInterval(() => {
      for (const id of this.entries.keys()) void this.submit(id, { kind: 'TICK' }).catch((err) => this.emit('error', err));
    }, tickMs);
  }

  stop() {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
  }

  list() {
    return [...this.entries.values()].map((e) => ({ id: e.config.id, name: e.config.name, mode: e.state.mode, stage: e.state.stage }));
  }

  has(id: string) {
    return this.entries.has(id);
  }

  createJunction(input: { id: string; name: string; phases?: Phase[]; timing?: Partial<Timing>; weights?: Partial<Weights> }) {
    if (this.entries.has(input.id)) throw new ConflictError(`Junction ${input.id} already exists`);
    let config: JunctionConfig;
    try {
      config = buildConfig(input);
    } catch (err) {
      throw new InvalidConfigError((err as Error).message);
    }
    const r = createInitialState(config, this.clock());
    this.store.insertJunction(config, r.state, r.audit);
    this.entries.set(config.id, { config, state: r.state, version: 1, mailbox: Promise.resolve() });
    for (const fx of r.effects) this.controller.send(fx);
    this.emit('junctions');
    this.emit('change', config.id);
    return this.snapshot(config.id);
  }

  submit(junctionId: string, input: EngineInput, idempotency?: { kind: 'event' | 'command'; key: string }): Promise<SubmitResult> {
    const entry = this.entries.get(junctionId);
    if (!entry) return Promise.reject(new NotFoundError(`Junction ${junctionId} not found`));
    const turn = entry.mailbox.then(() => this.apply(entry, input, idempotency));
    entry.mailbox = turn.catch(() => {}); // a failed turn must not wedge the mailbox
    return turn;
  }

  private apply(entry: Entry, input: EngineInput, idem?: { kind: 'event' | 'command'; key: string }): SubmitResult {
    if (idem) {
      const prior = this.store.findProcessed(idem.kind, idem.key);
      if (prior) return { outcome: JSON.parse(prior), duplicate: true };
    }
    const r = process(entry.state, entry.config, input, this.clock());
    const changed = r.audit.length > 0 || r.effects.length > 0 || JSON.stringify(r.state) !== JSON.stringify(entry.state);
    if (changed || idem) {
      entry.version = this.store.commit({
        junctionId: entry.config.id,
        expectedVersion: entry.version,
        state: r.state,
        audit: r.audit,
        idempotency: idem ? { ...idem, outcome: JSON.stringify(r.outcome) } : undefined,
      });
      entry.state = r.state;
    }
    // side effects only after the state is durably committed
    for (const fx of r.effects) this.controller.send(fx);
    if (changed) this.emit('change', entry.config.id);
    return { outcome: r.outcome, duplicate: false };
  }

  snapshot(id: string) {
    const e = this.entries.get(id);
    if (!e) throw new NotFoundError(`Junction ${id} not found`);
    const now = this.clock();
    const s = e.state;
    const t = e.config.timing;
    const stageDuration = s.stage === 'YELLOW' ? t.yellowMs : s.stage === 'ALL_RED' ? t.allRedMs : null;
    return {
      config: e.config,
      state: s,
      version: e.version,
      serverTime: now,
      derived: {
        stageElapsedMs: now - s.stageStartedAt,
        // clearance timers run from controller confirmation; until then the full duration is still ahead
        stageRemainingMs: stageDuration === null ? null : Math.max(0, stageDuration - (timerStart(s) == null ? 0 : now - timerStart(s)!)),
        greenElapsedMs: s.stage === 'GREEN' ? now - s.greenStartedAt : null,
        manualRemainingMs: s.manual ? Math.max(0, s.manual.expiresAt - now) : null,
        phaseScores: scorePhases(s, e.config, now),
        queueTotal: Object.values(s.queues).reduce((n, q) => n + q.length, 0),
      },
    };
  }

  history(id: string, f: HistoryFilter) {
    if (!this.entries.has(id)) throw new NotFoundError(`Junction ${id} not found`);
    return this.store.history(id, f);
  }

  pendingCommandId(id: string) {
    return this.entries.get(id)?.state.controller.pending?.commandId ?? null;
  }
}

/** Mirrors the engine: clearance timers run from confirmation, except a fail-safe yellow which runs from command time. */
function timerStart(s: JunctionState): number | null {
  if (s.stageConfirmedAt != null) return s.stageConfirmedAt;
  return s.degradedReason && s.stage === 'YELLOW' ? s.stageStartedAt : null;
}
