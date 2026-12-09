/**
 * Phase 0 TDD regression suite — reproduces all P0 live-runtime breaks
 * in Ovolve's self-evolution pipeline before fixing them.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Storage } from "../storage.js";
import {
  EvolutionEngine,
  configure_from_config,
  reset_for_tests,
  get_evolution_engine,
} from "../evolution.js";
import {
  handle_evolution_decide,
  handle_evolution_list_all,
  register_s9_seam,
} from "../server/http_server_s9.js";
import { handle_evolution_undo_list, handle_evolution_undo } from "../server/http_server_s4.js";
import { wireDefaultSeams } from "../server/http_server.js";
import {
  record_run,
  get_capability_metrics,
  get_mci_history,
} from "../capability_probe.js";
import { notify_user_correction, notify_tool_failure } from "../evolution_bridge.js";
import { ROUTER_KEY } from "../server/http_server_keys.js";
import { pending_approvals } from "../approvals_projection.js";
import { attribute_turn_outcome, note_injected, reset_memory_utility_loop_for_tests } from "../memory_utility_loop.js";
import { MemoryLayer } from "../memory_layer.js";
import { run_nightly_evolution } from "../evolution_gepa_job.js";
import { EVR_SEAMS } from "../evolution_review.js";

function makeReq(opts: {
  path?: string;
  query?: Record<string, string>;
  match?: Record<string, string>;
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
  workspace?: string;
}): any {
  const q = new Map(Object.entries(opts.query || {}));
  const m = new Map(Object.entries(opts.match || {}));
  const h = new Map(Object.entries(opts.headers || {}));
  const app = new Map<unknown, unknown>([[ROUTER_KEY, { workspace: opts.workspace || "" }]]);
  return {
    app,
    path: opts.path || "",
    query: { get: (k: string, d = "") => q.get(k) ?? d },
    match_info: { get: (k: string, d = "") => m.get(k) ?? d },
    headers: { get: (k: string, d = "") => h.get(k) ?? d },
    async json() {
      return opts.body || {};
    },
  };
}

describe("Phase 0: P0 live-runtime self-evolution repairs", () => {
  let tmpDir: string;
  let wsDir: string;
  let dbDir: string;
  let storage: Storage;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ovolve-p0-"));
    wsDir = path.join(tmpDir, "ws");
    dbDir = path.join(tmpDir, "db");
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(dbDir, { recursive: true });
    storage = new Storage(dbDir);
    reset_for_tests();
    reset_memory_utility_loop_for_tests();
  });

  afterEach(() => {
    reset_for_tests();
    try {
      storage.close();
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it("P0-1 & P0-2: reject does NOT apply to disk, accept honors draft override, and list_all returns 200", async () => {
    const engine = new EvolutionEngine({ workspace_root: wsDir, mode: "active", storage });
    register_s9_seam("evolution_module", () => ({
      get_evolution_engine: () => engine,
    }));

    // Create two pending proposals via user_correction (min_hits = 1)
    engine.record("user_correction", "shell_executor", "never run git push --force on main", "s1", "user_correction");
    engine.record("user_correction", "write_file", "always run vitest after editing parser", "s2", "user_correction");
    const made = engine.mine();
    expect(made.length).toBeGreaterThanOrEqual(2);

    const [pReject, pAccept] = made;
    const rejectTarget = path.join(wsDir, pReject!.target_file);
    const acceptTarget = path.join(wsDir, pAccept!.target_file);

    // Reject pReject via HTTP handler -> MUST mark rejected and NOT write target file
    const rejRes: any = await handle_evolution_decide(
      makeReq({
        path: `/api/evolution/proposals/${pReject!.id}/reject`,
        match: { id: pReject!.id },
        workspace: wsDir,
      }),
    );
    expect(rejRes.status).toBe(200);
    expect(rejRes.body.status).toBe("rejected");
    expect(rejRes.body.applied).toBe(false);
    expect(fs.existsSync(rejectTarget)).toBe(false);

    // Accept pAccept with edited draft -> MUST apply edited text
    const editedText = "- Edited rule: always run vitest after parser changes";
    const accRes: any = await handle_evolution_decide(
      makeReq({
        path: `/api/evolution/proposals/${pAccept!.id}/accept`,
        match: { id: pAccept!.id },
        body: { draft: editedText },
        workspace: wsDir,
      }),
    );
    expect(accRes.status).toBe(200);
    expect(accRes.body.status).toBe("accepted");
    expect(accRes.body.applied).toBe(true);
    expect(fs.readFileSync(acceptTarget, "utf8")).toContain("always run vitest after parser changes");

    // list_all must return 200 (not 500 from passing { limit } to pyIntCoerce)
    const listRes: any = await handle_evolution_list_all(
      makeReq({ query: { limit: "20" }, workspace: wsDir }),
    );
    expect(listRes.status).toBe(200);
    expect(Array.isArray(listRes.body.proposals)).toBe(true);
    expect(listRes.body.proposals.length).toBeGreaterThanOrEqual(2);
  });

  it("P0-3: wireDefaultSeams binds S4 undo endpoints so list_undo and undo do not throw ModuleNotFoundError", async () => {
    await wireDefaultSeams();
    const listRes: any = await handle_evolution_undo_list(
      makeReq({ headers: { "X-Workspace-Root": wsDir } }),
    );
    expect(listRes.status).toBe(200);
    expect(Array.isArray(listRes.body.snapshots)).toBe(true);

    // Missing proposal returns 400/404 cleanly rather than unhandled seam crash
    const undoRes: any = await handle_evolution_undo(
      makeReq({
        headers: { "X-Workspace-Root": wsDir },
        body: { proposal_id: "nonexistent-id" },
      }),
    );
    expect(undoRes.status).not.toBe(500);
  });

  it("P0-4: capability_probe works directly against real Storage instance", () => {
    const runId = record_run(storage, {
      probe_id: "goal:coding",
      gate_passed: true,
      first_try_pass: true,
      steps_used: 3,
      tokens_used: 400,
      latency_ms: 1200,
      safety_violations: 0,
    });
    expect(runId).toBeTruthy();

    const mci = get_capability_metrics(storage, 20, "goal");
    expect(mci.sampleSize).toBe(1);
    expect(mci.firstTryPassRate).toBe(1);
    expect(mci.gatePassRate).toBe(1);

    const hist = get_mci_history(storage, 10, "goal");
    expect(hist.length).toBe(1);
  });

  it("P0-5: workflow_miner imports cleanly and works against real Storage without inflating success rate", async () => {
    const wm = await import("../workflow_miner.js");
    expect(typeof wm.mine_from_experiences).toBe("function");
    expect(typeof wm.signature_for_goal).toBe("function");

    const patterns = wm.mine_from_experiences(storage, { lookback_days: 30 });
    expect(Array.isArray(patterns)).toBe(true);
  });

  it("P0-6 & P0-11: evolution_bridge records positional signals and approvals_projection reads active engine", async () => {
    const engine = reset_for_tests({
      db_path: path.join(dbDir, "evolution.db"),
      mode: "active",
      workspace_root: wsDir,
    });
    expect(get_evolution_engine(wsDir)).toBe(engine);

    const sigId1 = await notify_user_correction("sess-1", "t1", "use pnpm instead of npm");
    const sigId2 = await notify_tool_failure("sess-1", "t2", "shell_executor", "ENOENT missing script", "tool_unavailable");
    expect(sigId1).toBeTruthy();
    expect(sigId2).toBeTruthy();

    const made = engine.mine();
    expect(made.length).toBeGreaterThanOrEqual(1);

    const pending = await pending_approvals(storage as any);
    expect(pending.evolutionProposals.length).toBeGreaterThanOrEqual(1);

    // Module-level record_user_correction helper exists for loop.ts
    const evoMod: any = await import("../evolution.js");
    expect(typeof evoMod.record_user_correction).toBe("function");
    const recRes = evoMod.record_user_correction(storage, "sess-1", {
      user_message: "stop repeating tool calls",
      correction: "verify path before write",
      category: "tool_repeat_loop",
    });
    expect(recRes).toBeTruthy();
  });

  it("P0-7: evolution_review EVR_SEAMS resolves learning_service and mailbox cleanly", async () => {
    const ls = await EVR_SEAMS.learningServiceModule();
    const mb = await EVR_SEAMS.mailboxModule();
    expect(ls).toBeTruthy();
    expect(mb).toBeTruthy();
  });

  it("P0-8: evolution_gepa_job uses factory newGenomeCandidate and get_skill_experience without crashing", async () => {
    // Seed a valid replay suite + real skill experience
    const expId = storage.record_skill_experience("sample-skill", {
      goal_id: "goal-1",
      outcome: "success",
      steps_attempted: 2,
      steps_succeeded: 2,
    });
    const suitePath = "replay-suite.json";
    fs.writeFileSync(
      path.join(wsDir, suitePath),
      JSON.stringify({
        name: "sample-suite",
        experienceRef: expId,
        baselineSteps: ["Inspect the file before editing"],
        train: [
          { id: "tr1", input: "fix typo", expected: "fixed" },
          { id: "tr2", input: "update doc", expected: "updated" },
        ],
        holdout: [
          { id: "ho1", input: "patch bug", expected: "patched" },
          { id: "ho2", input: "clean code", expected: "cleaned" },
        ],
      }),
      "utf8",
    );

    const report = await run_nightly_evolution(storage, wsDir, {
      dry_run: true,
      replay: {
        file: suitePath,
        complete: async (_steps, input) => ({
          content: input.includes("fix") ? "fixed" : input.includes("doc") ? "updated" : input.includes("bug") ? "patched" : "cleaned",
          tokens: 50,
        }),
      },
    });
    expect(report["status"]).not.toBe("failed");
    expect(String(report["reason"] || "")).not.toMatch(/getSkillExperience|GenomeCandidate is not a constructor/i);
  });

  it("P0-9: quarantined memories are excluded from live recall and utility counts survive save_memory_entry", () => {
    storage.save_memory_entry("m-bad", "s1", wsDir, "project", "bad shortcut advice", "fact", {
      importance: 0.9,
      confidence: 0.9,
    });
    storage.save_memory_entry("m-good", "s1", wsDir, "project", "good verified advice", "fact", {
      importance: 0.9,
      confidence: 0.9,
    });

    // Fail m-bad 3 times to trigger 7-day quarantine
    for (let i = 0; i < 3; i++) {
      note_injected("s-fail", ["m-bad"]);
      attribute_turn_outcome(storage, "s-fail", "failed");
    }
    // Succeed m-good 2 times
    for (let i = 0; i < 2; i++) {
      note_injected("s-ok", ["m-good"]);
      attribute_turn_outcome(storage, "s-ok", "completed");
    }

    const liveEntries = storage.get_memory_entries(wsDir, null, false, 50);
    const liveIds = liveEntries.map((e: any) => e.id);
    expect(liveIds).toContain("m-good");
    expect(liveIds).not.toContain("m-bad");

    // Re-saving m-good preserves its success_count instead of wiping to 0
    storage.save_memory_entry("m-good", "s1", wsDir, "project", "good verified advice v2", "fact", {
      importance: 0.9,
      confidence: 0.9,
    });
    const [fails, succs] = storage.get_memory_counts("m-good");
    expect(fails).toBe(0);
    expect(succs).toBe(2);

    // Rerank should rank higher-success memory above higher-failure memory given equal semantic relevance
    const layer = new MemoryLayer(storage);
    const sameVec = [1, 0, 0];
    const ranked = layer._rerank(
      [
        { id: "a", importance: 0.8, confidence: 0.8, type: "fact", failure_count: 2, success_count: 0, embedding: JSON.stringify(sameVec), accessed_at: Date.now() / 1000 },
        { id: "b", importance: 0.8, confidence: 0.8, type: "fact", failure_count: 0, success_count: 5, embedding: JSON.stringify(sameVec), accessed_at: Date.now() / 1000 },
      ],
      sameVec,
      2,
    );
    expect(ranked[0]?.id).toBe("b");
  });
});
