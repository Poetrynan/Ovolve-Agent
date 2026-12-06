/**
 * Wave1 harness dataplane smoke: trajectory + MCI compute/source filter.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  open_trajectory,
  read_trajectory,
  TRAJECTORY_SCHEMA,
  redact_text,
} from "../trajectory.js";
import {
  compute_mci,
  REAL_GOAL_PROBE_PREFIX,
} from "../capability_probe.js";
import {
  note_injected,
  take_injected,
  attribute_turn_outcome,
} from "../memory_utility_loop.js";

describe("trajectory", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ovolve-traj-"));
  });

  afterEach(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it("writes run.started, metadata, and run.ended", () => {
    const w = open_trajectory({
      run_id: "sess:turn_1",
      kind: "turn",
      session_id: "sess",
      directory: dir,
    });
    expect(w).not.toBeNull();
    w!.emit("tool.call", { name: "read_file", ok: true });
    w!.end({ ok: true });
    const events = read_trajectory("sess:turn_1", dir);
    expect(events[0]?.event).toBe("run.started");
    expect(events.some((e) => e.event === "trace.metadata")).toBe(true);
    const meta = events.find((e) => e.event === "trace.metadata") as any;
    expect(meta.schema).toBe(TRAJECTORY_SCHEMA);
    expect(meta.harness?.type).toBe("ovolve");
    expect(events.some((e) => e.event === "tool.call")).toBe(true);
    expect(events[events.length - 1]?.event).toBe("run.ended");
  });

  it("redacts bearer tokens", () => {
    expect(redact_text("Authorization: Bearer abc.def.ghi")).toContain("<redacted>");
  });
});

describe("capability MCI", () => {
  it("computes weighted MCI", () => {
    const m = compute_mci([
      { first_try_pass: 1, gate_passed: 1, steps_used: 2, tokens_used: 100, safety_violations: 0 },
      { first_try_pass: 0, gate_passed: 1, steps_used: 4, tokens_used: 200, safety_violations: 0 },
    ]);
    expect(m.sampleSize).toBe(2);
    expect(m.mci).toBeGreaterThan(0);
    expect(m.firstTryPassRate).toBe(0.5);
    expect(m.gatePassRate).toBe(1);
  });

  it("uses goal: prefix for real runs", () => {
    expect(REAL_GOAL_PROBE_PREFIX).toBe("goal:");
  });
});

describe("memory utility loop", () => {
  it("tracks injected ids and attributes success", () => {
    const counts = new Map<string, { f: number; s: number }>();
    const storage = {
      increment_memory_success(id: string) {
        const c = counts.get(id) || { f: 0, s: 0 };
        c.s += 1;
        counts.set(id, c);
        return c.s;
      },
      increment_memory_failure(id: string) {
        const c = counts.get(id) || { f: 0, s: 0 };
        c.f += 1;
        counts.set(id, c);
        return c.f;
      },
      get_memory_counts(id: string): [number, number] {
        const c = counts.get(id) || { f: 0, s: 0 };
        return [c.f, c.s];
      },
      set_memory_quarantine() {
        return true;
      },
    };
    note_injected("s1", ["m1", "m2"]);
    expect(take_injected("s1").sort()).toEqual(["m1", "m2"]);
    note_injected("s1", ["m1"]);
    attribute_turn_outcome(storage, "s1", "completed");
    expect(counts.get("m1")?.s).toBe(1);
  });
});
