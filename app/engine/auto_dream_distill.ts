/**
 * auto_dream_distill.ts — interval gates for Auto Dream / Auto Distill.
 *
 * Dream consolidates recent memories into durable proposals.
 * Distill mines repeated workflows into skill / habit candidates.
 * Auto triggers default OFF; both refuse to run when the memory write-gate is locked.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { is_memory_write_enabled } from "./memory_write_gate.js";
import { type CriticMode, CRITIC_MODES } from "./critic_review.js";

export const DEFAULT_DREAM_INTERVAL_DAYS = 7;
export const DEFAULT_DISTILL_INTERVAL_DAYS = 30;
export const AUTO_LOOP_CHECK_INTERVAL_MS = 15 * 60 * 1000;
export const MIN_SPAWN_GAP_MS = 10_000;

export type IntervalSkipReason =
  | "disabled"
  | "write_gate"
  | "project_too_young"
  | "too_recent"
  | "spawn_gap"
  | "due";

export interface IntervalDecision {
  run: boolean;
  reason: IntervalSkipReason;
}

export interface DreamDistillBlock {
  auto: boolean;
  interval_days: number;
}

export interface LoopConfig {
  dream: DreamDistillBlock;
  distill: DreamDistillBlock;
  critic: { mode: CriticMode };
}

export interface CriticLedgerEntry {
  at_ms: number;
  goal_id: string;
  verdict: string;
  mode: string;
  confidence: number;
  issues: string[];
}

export interface AutoLoopState {
  last_dream_ms: number | null;
  last_distill_ms: number | null;
  project_start_ms: number | null;
  critic_log: CriticLedgerEntry[];
}

const CRITIC_LOG_CAP = 40;

const DAY_MS = 24 * 60 * 60 * 1000;

function _as_record(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function _bool(v: unknown, fallback: boolean): boolean {
  return typeof v === "boolean" ? v : fallback;
}

function _positive_int(v: unknown, fallback: number): number {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

/** Clamp interval days to 1..365 for UI / API patches. */
export function clamp_interval_days(v: unknown, fallback: number): number {
  const n = _positive_int(v, fallback);
  return Math.min(365, n);
}

function _critic_mode(v: unknown): CriticMode {
  const s = String(v ?? "").trim().toLowerCase();
  return (CRITIC_MODES as readonly string[]).includes(s) ? (s as CriticMode) : "shadow";
}

export function parse_loop_config(cfg: unknown): LoopConfig {
  const root = _as_record(cfg);
  const dream = _as_record(root["dream"]);
  const distill = _as_record(root["distill"]);
  const critic = _as_record(root["critic"]);
  return {
    dream: {
      auto: _bool(dream["auto"], false),
      interval_days: _positive_int(dream["interval_days"], DEFAULT_DREAM_INTERVAL_DAYS),
    },
    distill: {
      auto: _bool(distill["auto"], false),
      interval_days: _positive_int(distill["interval_days"], DEFAULT_DISTILL_INTERVAL_DAYS),
    },
    critic: {
      mode: _critic_mode(critic["mode"]),
    },
  };
}

export function should_run_interval_job(input: {
  enabled: boolean;
  interval_days: number;
  last_run_ms: number | null;
  project_start_ms: number | null;
  now_ms: number;
}): IntervalDecision {
  if (!input.enabled) return { run: false, reason: "disabled" };
  const interval_ms = Math.max(1, input.interval_days) * DAY_MS;
  if (input.last_run_ms == null) {
    if (input.project_start_ms == null || input.now_ms - input.project_start_ms < interval_ms) {
      return { run: false, reason: "project_too_young" };
    }
    return { run: true, reason: "due" };
  }
  if (input.now_ms - input.last_run_ms < interval_ms) {
    return { run: false, reason: "too_recent" };
  }
  return { run: true, reason: "due" };
}

export function should_auto_dream(input: {
  cfg: unknown;
  last_run_ms: number | null;
  project_start_ms: number | null;
  now_ms: number;
}): IntervalDecision {
  if (!is_memory_write_enabled()) return { run: false, reason: "write_gate" };
  const loops = parse_loop_config(input.cfg);
  return should_run_interval_job({
    enabled: loops.dream.auto,
    interval_days: loops.dream.interval_days,
    last_run_ms: input.last_run_ms,
    project_start_ms: input.project_start_ms,
    now_ms: input.now_ms,
  });
}

export function should_auto_distill(input: {
  cfg: unknown;
  last_run_ms: number | null;
  project_start_ms: number | null;
  now_ms: number;
}): IntervalDecision {
  if (!is_memory_write_enabled()) return { run: false, reason: "write_gate" };
  const loops = parse_loop_config(input.cfg);
  return should_run_interval_job({
    enabled: loops.distill.auto,
    interval_days: loops.distill.interval_days,
    last_run_ms: input.last_run_ms,
    project_start_ms: input.project_start_ms,
    now_ms: input.now_ms,
  });
}

/** Persist last-run stamps beside the agent DB. */
export function auto_loop_state_path(db_dir: string): string {
  return path.join(db_dir, "auto_loops.json");
}

export function load_auto_loop_state(db_dir: string): AutoLoopState {
  const empty: AutoLoopState = {
    last_dream_ms: null,
    last_distill_ms: null,
    project_start_ms: null,
    critic_log: [],
  };
  try {
    const raw = JSON.parse(fs.readFileSync(auto_loop_state_path(db_dir), "utf8")) as Record<string, unknown>;
    const num = (k: string): number | null => {
      const v = raw[k];
      const n = typeof v === "number" ? v : Number(v);
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    const log = Array.isArray(raw["critic_log"])
      ? (raw["critic_log"] as CriticLedgerEntry[]).filter((e) => e && typeof e === "object")
      : [];
    return {
      last_dream_ms: num("last_dream_ms"),
      last_distill_ms: num("last_distill_ms"),
      project_start_ms: num("project_start_ms") ?? Date.now(),
      critic_log: log.slice(-CRITIC_LOG_CAP),
    };
  } catch {
    return { ...empty, project_start_ms: Date.now() };
  }
}

/** Append a critic verdict for the Evolution settings ledger. */
export function append_critic_ledger(
  db_dir: string,
  entry: Omit<CriticLedgerEntry, "at_ms"> & { at_ms?: number },
): void {
  const state = load_auto_loop_state(db_dir);
  state.critic_log = [
    ...state.critic_log,
    {
      at_ms: entry.at_ms ?? Date.now(),
      goal_id: String(entry.goal_id || ""),
      verdict: String(entry.verdict || ""),
      mode: String(entry.mode || "shadow"),
      confidence: Number(entry.confidence) || 0,
      issues: Array.isArray(entry.issues) ? entry.issues.map(String).slice(0, 8) : [],
    },
  ].slice(-CRITIC_LOG_CAP);
  save_auto_loop_state(db_dir, state);
}

export function save_auto_loop_state(db_dir: string, state: AutoLoopState): void {
  const p = auto_loop_state_path(db_dir);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
  fs.renameSync(tmp, p);
}

export type DreamRunner = () => Promise<void> | void;
export type DistillRunner = () => Promise<number> | number;

export interface AutoDreamDistillHooks {
  get_config: () => unknown;
  db_dir: string;
  run_dream: DreamRunner;
  run_distill: DistillRunner;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/**
 * Background ticker. Check interval is minutes-scale; job due-ness uses day intervals.
 */
export class AutoDreamDistillScheduler {
  private _hooks: AutoDreamDistillHooks;
  private _timer: ReturnType<typeof setTimeout> | null = null;
  private _running = false;
  private _tickBusy = false;
  private _lastDreamSpawn = 0;
  private _lastDistillSpawn = 0;

  constructor(hooks: AutoDreamDistillHooks) {
    this._hooks = hooks;
  }

  start(): void {
    if (this._running) return;
    this._running = true;
    const state = load_auto_loop_state(this._hooks.db_dir);
    if (state.project_start_ms == null) {
      state.project_start_ms = Date.now();
      save_auto_loop_state(this._hooks.db_dir, state);
    }
    this._arm();
  }

  stop(): void {
    this._running = false;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  private _arm(): void {
    if (!this._running) return;
    this._timer = setTimeout(() => {
      void this.tick().finally(() => this._arm());
    }, AUTO_LOOP_CHECK_INTERVAL_MS);
  }

  async tick(now_ms: number = Date.now()): Promise<{ dream: IntervalDecision; distill: IntervalDecision }> {
    if (this._tickBusy) {
      const skip: IntervalDecision = { run: false, reason: "spawn_gap" };
      return { dream: skip, distill: skip };
    }
    this._tickBusy = true;
    try {
      const cfg = this._hooks.get_config();
      const state = load_auto_loop_state(this._hooks.db_dir);
      const log = this._hooks.log ?? (() => undefined);

      let dream = should_auto_dream({
        cfg,
        last_run_ms: state.last_dream_ms,
        project_start_ms: state.project_start_ms,
        now_ms,
      });
      if (dream.run && now_ms - this._lastDreamSpawn < MIN_SPAWN_GAP_MS) {
        dream = { run: false, reason: "spawn_gap" };
      }
      if (dream.run) {
        this._lastDreamSpawn = now_ms;
        log("[auto-dream] triggering", { reason: dream.reason });
        try {
          await this._hooks.run_dream();
          state.last_dream_ms = Date.now();
          save_auto_loop_state(this._hooks.db_dir, state);
        } catch (e) {
          log("[auto-dream] failed", { error: String(e) });
        }
      }

      let distill = should_auto_distill({
        cfg,
        last_run_ms: state.last_distill_ms,
        project_start_ms: state.project_start_ms,
        now_ms,
      });
      if (distill.run && now_ms - this._lastDistillSpawn < MIN_SPAWN_GAP_MS) {
        distill = { run: false, reason: "spawn_gap" };
      }
      if (distill.run) {
        this._lastDistillSpawn = now_ms;
        log("[auto-distill] triggering", { reason: distill.reason });
        try {
          const n = await this._hooks.run_distill();
          state.last_distill_ms = Date.now();
          save_auto_loop_state(this._hooks.db_dir, state);
          log("[auto-distill] done", { created: n });
        } catch (e) {
          log("[auto-distill] failed", { error: String(e) });
        }
      }

      return { dream, distill };
    } finally {
      this._tickBusy = false;
    }
  }
}

let _scheduler: AutoDreamDistillScheduler | null = null;

export function get_auto_dream_distill_scheduler(): AutoDreamDistillScheduler | null {
  return _scheduler;
}

export function start_auto_dream_distill(hooks: AutoDreamDistillHooks): AutoDreamDistillScheduler {
  if (_scheduler) _scheduler.stop();
  _scheduler = new AutoDreamDistillScheduler(hooks);
  _scheduler.start();
  return _scheduler;
}

export function stop_auto_dream_distill(): void {
  _scheduler?.stop();
  _scheduler = null;
}
