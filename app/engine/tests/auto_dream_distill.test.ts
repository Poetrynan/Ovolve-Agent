/**
 * Auto Dream / Distill decision helpers (MiMo-style interval gates).
 */
import { describe, it, expect, beforeEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  DEFAULT_DREAM_INTERVAL_DAYS,
  DEFAULT_DISTILL_INTERVAL_DAYS,
  append_critic_ledger,
  clamp_interval_days,
  load_auto_loop_state,
  parse_loop_config,
  should_run_interval_job,
  should_auto_dream,
  should_auto_distill,
} from "../auto_dream_distill.js";
import {
  is_memory_write_enabled,
  set_memory_write_disabled_from_config,
  _reset_write_gate,
} from "../memory_write_gate.js";

const DAY_MS = 24 * 60 * 60 * 1000;

describe("memory write gate positive accessor", () => {
  beforeEach(() => {
    _reset_write_gate();
    delete process.env.OVOLVE_MEMORY_DISABLE_WRITE;
  });

  it("defaults to writes enabled", () => {
    expect(is_memory_write_enabled()).toBe(true);
  });

  it("disables when config sets memory.disable_write", () => {
    set_memory_write_disabled_from_config({ memory: { disable_write: true } });
    expect(is_memory_write_enabled()).toBe(false);
  });
});

describe("clamp_interval_days", () => {
  it("clamps to 1..365", () => {
    expect(clamp_interval_days(0, 7)).toBe(7);
    expect(clamp_interval_days(-3, 7)).toBe(7);
    expect(clamp_interval_days(3.9, 7)).toBe(3);
    expect(clamp_interval_days(400, 7)).toBe(365);
  });
});

describe("parse_loop_config", () => {
  it("defaults auto off with MiMo intervals", () => {
    const cfg = parse_loop_config({});
    expect(cfg.dream.auto).toBe(false);
    expect(cfg.dream.interval_days).toBe(DEFAULT_DREAM_INTERVAL_DAYS);
    expect(cfg.distill.auto).toBe(false);
    expect(cfg.distill.interval_days).toBe(DEFAULT_DISTILL_INTERVAL_DAYS);
    expect(cfg.critic.mode).toBe("shadow");
  });

  it("reads nested dream/distill/critic blocks", () => {
    const cfg = parse_loop_config({
      dream: { auto: true, interval_days: 3 },
      distill: { auto: true, interval_days: 14 },
      critic: { mode: "enforce" },
    });
    expect(cfg.dream).toEqual({ auto: true, interval_days: 3 });
    expect(cfg.distill).toEqual({ auto: true, interval_days: 14 });
    expect(cfg.critic.mode).toBe("enforce");
  });
});

describe("should_run_interval_job", () => {
  const now = 1_700_000_000_000;

  it("skips when disabled", () => {
    expect(
      should_run_interval_job({
        enabled: false,
        interval_days: 7,
        last_run_ms: null,
        project_start_ms: now - 30 * DAY_MS,
        now_ms: now,
      }),
    ).toEqual({ run: false, reason: "disabled" });
  });

  it("skips young projects on first run", () => {
    expect(
      should_run_interval_job({
        enabled: true,
        interval_days: 7,
        last_run_ms: null,
        project_start_ms: now - 2 * DAY_MS,
        now_ms: now,
      }),
    ).toEqual({ run: false, reason: "project_too_young" });
  });

  it("runs when project is old enough and never ran", () => {
    expect(
      should_run_interval_job({
        enabled: true,
        interval_days: 7,
        last_run_ms: null,
        project_start_ms: now - 10 * DAY_MS,
        now_ms: now,
      }),
    ).toEqual({ run: true, reason: "due" });
  });

  it("skips when last run is too recent", () => {
    expect(
      should_run_interval_job({
        enabled: true,
        interval_days: 7,
        last_run_ms: now - 2 * DAY_MS,
        project_start_ms: now - 40 * DAY_MS,
        now_ms: now,
      }),
    ).toEqual({ run: false, reason: "too_recent" });
  });

  it("runs when interval elapsed", () => {
    expect(
      should_run_interval_job({
        enabled: true,
        interval_days: 7,
        last_run_ms: now - 8 * DAY_MS,
        project_start_ms: now - 40 * DAY_MS,
        now_ms: now,
      }),
    ).toEqual({ run: true, reason: "due" });
  });
});

describe("should_auto_dream / should_auto_distill", () => {
  beforeEach(() => {
    _reset_write_gate();
    delete process.env.OVOLVE_MEMORY_DISABLE_WRITE;
  });

  const base = {
    last_run_ms: null as number | null,
    project_start_ms: Date.now() - 40 * DAY_MS,
    now_ms: Date.now(),
  };

  it("dream refuses when writes are disabled even if auto is on", () => {
    set_memory_write_disabled_from_config({ memory: { disable_write: true } });
    const r = should_auto_dream({
      ...base,
      cfg: { dream: { auto: true, interval_days: 7 } },
    });
    expect(r.run).toBe(false);
    expect(r.reason).toBe("write_gate");
  });

  it("distill refuses when writes are disabled", () => {
    set_memory_write_disabled_from_config({ memory: { disable_write: true } });
    const r = should_auto_distill({
      ...base,
      cfg: { distill: { auto: true, interval_days: 30 } },
    });
    expect(r.run).toBe(false);
    expect(r.reason).toBe("write_gate");
  });

  it("dream runs when auto on, writes enabled, interval due", () => {
    const r = should_auto_dream({
      ...base,
      cfg: { dream: { auto: true, interval_days: 7 } },
    });
    expect(r).toEqual({ run: true, reason: "due" });
  });
});

describe("append_critic_ledger", () => {
  it("persists recent critic verdicts", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ovolve-loops-"));
    try {
      append_critic_ledger(dir, {
        goal_id: "g1",
        verdict: "SHIP",
        mode: "shadow",
        confidence: 0.9,
        issues: [],
      });
      const st = load_auto_loop_state(dir);
      expect(st.critic_log).toHaveLength(1);
      expect(st.critic_log[0].verdict).toBe("SHIP");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
