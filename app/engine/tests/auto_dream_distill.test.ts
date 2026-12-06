/**
 * Auto Dream / Distill decision helpers (MiMo-style interval gates).
 */
import { describe, it, expect, beforeEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  AUTO_DREAM_TITLE,
  AUTO_DISTILL_TITLE,
  AutoDreamDistillScheduler,
  DEFAULT_DREAM_INTERVAL_DAYS,
  DEFAULT_DISTILL_INTERVAL_DAYS,
  append_critic_ledger,
  append_loop_run_ledger,
  clamp_interval_days,
  compute_next_due_ms,
  evaluate_loop_status,
  hydrate_loop_config_defaults,
  is_system_session,
  load_auto_loop_state,
  parse_loop_config,
  save_auto_loop_state,
  should_run_interval_job,
  should_auto_dream,
  should_auto_distill,
} from "../auto_dream_distill.js";
import {
  is_memory_write_enabled,
  set_memory_write_disabled_from_config,
  _reset_write_gate,
} from "../memory_write_gate.js";
import {
  handle_evolution_get_loops,
  handle_evolution_run_loop,
} from "../server/http_server_s9.js";
import { SERVER_STATE, ROUTER_KEY } from "../server/http_server_keys.js";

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

  it("hydrates missing fresh-install defaults without clobbering overrides", () => {
    const fresh: Record<string, unknown> = {};
    hydrate_loop_config_defaults(fresh);
    expect(fresh).toMatchObject({
      memory: { disable_write: false },
      dream: { auto: false, interval_days: 7 },
      distill: { auto: false, interval_days: 30 },
      critic: { mode: "shadow" },
    });

    const custom: Record<string, unknown> = {
      memory: { enabled: true, disable_write: true },
      dream: { auto: true, interval_days: 3 },
      critic: { mode: "enforce" },
    };
    hydrate_loop_config_defaults(custom);
    expect(custom).toMatchObject({
      memory: { enabled: true, disable_write: true },
      dream: { auto: true, interval_days: 3 },
      distill: { auto: false, interval_days: 30 },
      critic: { mode: "enforce" },
    });
  });

  it("documents default loop and write-gate keys in config.example.json", () => {
    const examplePath = path.resolve(import.meta.dirname, "..", "..", "config.example.json");
    const parsed = JSON.parse(fs.readFileSync(examplePath, "utf8")) as Record<string, any>;
    expect(parsed.memory?.disable_write).toBe(false);
    expect(parsed.dream).toEqual({ auto: false, interval_days: 7 });
    expect(parsed.distill).toEqual({ auto: false, interval_days: 30 });
    expect(parsed.critic).toEqual({ mode: "shadow" });
    expect(typeof parsed.evolution?.mode).toBe("string");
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

describe("system session titles, schedule evaluation, and run ledger", () => {
  beforeEach(() => {
    _reset_write_gate();
    delete process.env.OVOLVE_MEMORY_DISABLE_WRITE;
  });

  it("identifies Auto Dream and Auto Distill system sessions", () => {
    expect(is_system_session({ title: AUTO_DREAM_TITLE })).toBe(true);
    expect(is_system_session({ title: AUTO_DISTILL_TITLE })).toBe(true);
    expect(is_system_session({ title: "Refactor auth module" })).toBe(false);
    expect(is_system_session(null)).toBe(false);
  });

  it("computes next due timestamps from last run or project start", () => {
    const start = 1_700_000_000_000;
    expect(
      compute_next_due_ms({
        enabled: false,
        interval_days: 7,
        last_run_ms: null,
        project_start_ms: start,
      }),
    ).toBeNull();
    expect(
      compute_next_due_ms({
        enabled: true,
        interval_days: 7,
        last_run_ms: null,
        project_start_ms: start,
      }),
    ).toBe(start + 7 * DAY_MS);
    const last = start + 10 * DAY_MS;
    expect(
      compute_next_due_ms({
        enabled: true,
        interval_days: 7,
        last_run_ms: last,
        project_start_ms: start,
      }),
    ).toBe(last + 7 * DAY_MS);
  });

  it("evaluates full schedule status including skip reason and next due", () => {
    const now = 1_700_000_000_000;
    const state = {
      last_dream_ms: now - 2 * DAY_MS,
      last_distill_ms: null,
      project_start_ms: now - 40 * DAY_MS,
      critic_log: [],
      run_log: [],
    };
    const dreamSt = evaluate_loop_status({
      kind: "dream",
      cfg: { dream: { auto: true, interval_days: 7 } },
      state,
      now_ms: now,
    });
    expect(dreamSt.title).toBe(AUTO_DREAM_TITLE);
    expect(dreamSt.decision).toEqual({ run: false, reason: "too_recent" });
    expect(dreamSt.next_due_ms).toBe(state.last_dream_ms! + 7 * DAY_MS);

    const distillSt = evaluate_loop_status({
      kind: "distill",
      cfg: { distill: { auto: true, interval_days: 30 } },
      state,
      now_ms: now,
    });
    expect(distillSt.title).toBe(AUTO_DISTILL_TITLE);
    expect(distillSt.decision).toEqual({ run: true, reason: "due" });
  });

  it("persists both dream and distill run ledger entries in a single scheduler tick", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ovolve-sched-"));
    const prevTrajOff = process.env.OVOLVE_TRAJECTORY_OFF;
    process.env.OVOLVE_TRAJECTORY_OFF = "1";
    try {
      const now = 1_700_000_000_000;
      save_auto_loop_state(dir, {
        last_dream_ms: null,
        last_distill_ms: null,
        project_start_ms: now - 45 * DAY_MS,
        critic_log: [],
        run_log: [],
      });
      let dreamed = 0;
      let distilled = 0;
      const sched = new AutoDreamDistillScheduler({
        db_dir: dir,
        get_config: () => ({
          dream: { auto: true, interval_days: 7 },
          distill: { auto: true, interval_days: 30 },
        }),
        run_dream: async () => {
          dreamed += 1;
        },
        run_distill: async () => {
          distilled += 1;
          return 2;
        },
      });
      const res = await sched.tick(now);
      expect(res.dream).toEqual({ run: true, reason: "due" });
      expect(res.distill).toEqual({ run: true, reason: "due" });
      expect(dreamed).toBe(1);
      expect(distilled).toBe(1);

      const st = load_auto_loop_state(dir);
      expect(st.run_log).toHaveLength(2);
      expect(st.run_log[0].kind).toBe("dream");
      expect(st.run_log[0].title).toBe(AUTO_DREAM_TITLE);
      expect(st.run_log[1].kind).toBe("distill");
      expect(st.run_log[1].created).toBe(2);

      append_loop_run_ledger(dir, {
        kind: "dream",
        trigger: "manual",
        status: "skipped",
        reason: "write_gate",
      });
      expect(load_auto_loop_state(dir).run_log).toHaveLength(3);
    } finally {
      if (prevTrajOff === undefined) delete process.env.OVOLVE_TRAJECTORY_OFF;
      else process.env.OVOLVE_TRAJECTORY_OFF = prevTrajOff;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exposes loop schedule status and enforces write_gate skip reason on run-loop", async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ovolve-s9-loops-"));
    const prevHome = process.env.OVOLVE_HOME;
    const prevCfg = SERVER_STATE._CONFIG;
    process.env.OVOLVE_HOME = tmpHome;
    SERVER_STATE._CONFIG = {
      dream: { auto: true, interval_days: 7 },
      distill: { auto: false, interval_days: 30 },
      critic: { mode: "shadow" },
    };
    try {
      const app = new Map<unknown, unknown>([[ROUTER_KEY, { workspace: tmpHome }]]);
      const getReq: any = { query: { get: () => null }, app };

      const r1 = await handle_evolution_get_loops(getReq);
      expect(r1.status).toBe(200);
      const b1 = typeof r1.body === "string" ? JSON.parse(r1.body) : r1.body;
      expect(b1.dreamStatus.reason).toBe("project_too_young");
      expect(b1.dreamStatus.nextDueAt).toBeGreaterThan(0);
      expect(b1.distillStatus.reason).toBe("disabled");
      expect(b1.distillStatus.nextDueAt).toBe(0);

      // Lock write-gate and verify manual run-loop returns 409 with reason=write_gate and logs skip
      set_memory_write_disabled_from_config({ memory: { disable_write: true } });
      const runReq: any = {
        query: { get: () => null },
        app,
        json: async () => ({ kind: "dream" }),
      };
      const r2 = await handle_evolution_run_loop(runReq);
      expect(r2.status).toBe(409);
      const b2 = typeof r2.body === "string" ? JSON.parse(r2.body) : r2.body;
      expect(b2.skipped).toBe(true);
      expect(b2.reason).toBe("write_gate");

      const r3 = await handle_evolution_get_loops(getReq);
      const b3 = typeof r3.body === "string" ? JSON.parse(r3.body) : r3.body;
      expect(b3.writeEnabled).toBe(false);
      expect(b3.dreamStatus.reason).toBe("write_gate");
      expect(b3.runLog[0]).toMatchObject({
        kind: "dream",
        trigger: "manual",
        status: "skipped",
        reason: "write_gate",
      });
    } finally {
      if (prevHome === undefined) delete process.env.OVOLVE_HOME;
      else process.env.OVOLVE_HOME = prevHome;
      SERVER_STATE._CONFIG = prevCfg;
      _reset_write_gate();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
