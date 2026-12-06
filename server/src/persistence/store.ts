import { DatabaseSync } from 'node:sqlite';
import type { AuditDraft, JunctionConfig, JunctionState } from '../domain/types.js';

export interface AuditRow {
  id: number;
  junctionId: string;
  ts: number;
  type: string;
  direction: string | null;
  mode: string;
  details: Record<string, unknown>;
}

export interface HistoryFilter {
  type?: string[];
  direction?: string;
  mode?: string;
  since?: number;
  until?: number;
  beforeId?: number;
  limit?: number;
}

export interface StoredJunction {
  config: JunctionConfig;
  state: JunctionState;
  version: number;
}

export class ConcurrencyConflict extends Error {}

/**
 * SQLite persistence (node:sqlite, no native build).
 * - junctions: one row per junction with the full state snapshot + a version column (optimistic lock)
 * - audit_log: append-only; UPDATE/DELETE are blocked by triggers, so history is immutable
 * - processed_events / processed_commands: idempotency keys, written in the SAME transaction as the
 *   state change, so a retried request can never be applied twice even across a crash.
 */
export class Store {
  private db: DatabaseSync;

  constructor(file = ':memory:') {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS junctions (
        id          TEXT PRIMARY KEY,
        config_json TEXT NOT NULL,
        state_json  TEXT NOT NULL,
        version     INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit_log (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        junction_id  TEXT NOT NULL REFERENCES junctions(id),
        ts           INTEGER NOT NULL,
        type         TEXT NOT NULL,
        direction    TEXT,
        mode         TEXT NOT NULL,
        details_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_junction ON audit_log(junction_id, id);
      CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_log
        BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_log
        BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
      CREATE TABLE IF NOT EXISTS processed_events (
        event_id    TEXT PRIMARY KEY,
        junction_id TEXT NOT NULL,
        outcome     TEXT NOT NULL,
        received_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS processed_commands (
        command_id  TEXT PRIMARY KEY,
        junction_id TEXT NOT NULL,
        outcome     TEXT NOT NULL,
        received_at INTEGER NOT NULL
      );
    `);
  }

  close() {
    this.db.close();
  }

  loadAll(): StoredJunction[] {
    const rows = this.db.prepare('SELECT config_json, state_json, version FROM junctions ORDER BY id').all() as {
      config_json: string;
      state_json: string;
      version: number;
    }[];
    return rows.map((r) => ({ config: JSON.parse(r.config_json), state: JSON.parse(r.state_json), version: r.version }));
  }

  findProcessed(kind: 'event' | 'command', key: string): string | null {
    const sql = kind === 'event' ? 'SELECT outcome FROM processed_events WHERE event_id = ?' : 'SELECT outcome FROM processed_commands WHERE command_id = ?';
    const row = this.db.prepare(sql).get(key) as { outcome: string } | undefined;
    return row?.outcome ?? null;
  }

  insertJunction(config: JunctionConfig, state: JunctionState, audit: AuditDraft[]) {
    this.tx(() => {
      this.db
        .prepare('INSERT INTO junctions (id, config_json, state_json, version, updated_at) VALUES (?, ?, ?, 1, ?)')
        .run(config.id, JSON.stringify(config), JSON.stringify(state), Date.now());
      this.appendAudit(config.id, audit);
    });
  }

  /** Compare-and-swap the state (version check) + append audit + record idempotency key, in one transaction. */
  commit(args: {
    junctionId: string;
    expectedVersion: number;
    state: JunctionState;
    audit: AuditDraft[];
    idempotency?: { kind: 'event' | 'command'; key: string; outcome: string };
  }): number {
    return this.tx(() => {
      const next = args.expectedVersion + 1;
      const res = this.db
        .prepare('UPDATE junctions SET state_json = ?, version = ?, updated_at = ? WHERE id = ? AND version = ?')
        .run(JSON.stringify(args.state), next, Date.now(), args.junctionId, args.expectedVersion);
      if (Number(res.changes) !== 1) throw new ConcurrencyConflict(`junction ${args.junctionId} changed underneath us`);
      this.appendAudit(args.junctionId, args.audit);
      if (args.idempotency) {
        const sql =
          args.idempotency.kind === 'event'
            ? 'INSERT INTO processed_events (event_id, junction_id, outcome, received_at) VALUES (?, ?, ?, ?)'
            : 'INSERT INTO processed_commands (command_id, junction_id, outcome, received_at) VALUES (?, ?, ?, ?)';
        this.db.prepare(sql).run(args.idempotency.key, args.junctionId, args.idempotency.outcome, Date.now());
      }
      return next;
    });
  }

  history(junctionId: string, f: HistoryFilter): AuditRow[] {
    const where = ['junction_id = ?'];
    const params: (string | number)[] = [junctionId];
    if (f.type?.length) {
      // prefix match, so `MANUAL` finds MANUAL_OVERRIDE_ACCEPTED / _EXPIRED / _RELEASED
      where.push(`(${f.type.map(() => 'instr(type, ?) = 1').join(' OR ')})`);
      params.push(...f.type);
    }
    if (f.direction) {
      where.push('direction = ?');
      params.push(f.direction);
    }
    if (f.mode) {
      where.push('mode = ?');
      params.push(f.mode);
    }
    if (f.since) {
      where.push('ts >= ?');
      params.push(f.since);
    }
    if (f.until) {
      where.push('ts <= ?');
      params.push(f.until);
    }
    if (f.beforeId) {
      where.push('id < ?');
      params.push(f.beforeId);
    }
    const limit = Math.min(Math.max(f.limit ?? 100, 1), 500);
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT id, junction_id, ts, type, direction, mode, details_json FROM audit_log WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`)
      .all(...params) as { id: number; junction_id: string; ts: number; type: string; direction: string | null; mode: string; details_json: string }[];
    return rows.map((r) => ({ id: r.id, junctionId: r.junction_id, ts: r.ts, type: r.type, direction: r.direction, mode: r.mode, details: JSON.parse(r.details_json) }));
  }

  private appendAudit(junctionId: string, audit: AuditDraft[]) {
    const stmt = this.db.prepare('INSERT INTO audit_log (junction_id, ts, type, direction, mode, details_json) VALUES (?, ?, ?, ?, ?, ?)');
    for (const a of audit) stmt.run(junctionId, a.ts, a.type, a.direction, a.mode, JSON.stringify(a.details));
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}
