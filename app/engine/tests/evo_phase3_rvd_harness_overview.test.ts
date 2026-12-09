import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Storage } from "../storage.js";
import {
  getActiveCriticCalibration,
  runCriticRvdCalibration,
  type CriticOutcomePair,
} from "../evo_critic_calibrator.js";
import { run_critic_review } from "../critic_review.js";
import {
  evaluateHarnessCandidate,
  loadHarnessPolicy,
  saveHarnessPolicy,
  validateAndClampHarnessPolicy,
} from "../evo_meta_harness.js";
import { applyAndPersistPlaybookDeltas } from "../evo_playbook.js";
import { buildEvoHumanOverview } from "../evo_human_overview.js";
import {
  handle_evolution_get_harness_policy,
  handle_evolution_overview,
  handle_evolution_rbc_run,
  handle_evolution_revoke_session,
  handle_evolution_set_harness_policy,
} from "../server/http_server_s9.js";
import { ROUTER_KEY } from "../server/http_server_keys.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeRequest(opts: {
  storage: Storage;
  workspace: string;
  body?: unknown;
  path?: string;
}): any {
  const appMap = new Map<unknown, unknown>();
  appMap.set(ROUTER_KEY, { storage: opts.storage, workspace: opts.workspace });
  return {
    path: opts.path || "/api/evolution/overview",
    app: appMap,
    match_info: {},
    query: new URLSearchParams(),
    json: async () => opts.body ?? {},
  };
}

describe("Ovolve Evo-X Phase 3: Critic RVD Co-Evolution, Bounded Meta-Harness & Human Overview APIs", () => {
  let tmpDir: string;
  let storage: Storage;

  beforeEach(() => {
    tmpDir = makeTempDir("ovolve-evo-p3-");
    storage = new Storage(path.join(tmpDir, "db"));
  });

  afterEach(() => {
    try {
      storage.close();
    } catch {
      // ignore
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it("1. Critic RVD co-evolution calibrates confidence floor & rubric deltas on held-out slice and live-downgrades low-confidence SHIP", async () => {
    // Low-confidence SHIP verdicts (0.52-0.62) repeatedly failed physical tests, while >= 0.80 passed!
    const pairs: CriticOutcomePair[] = [
      { goalId: "g1", verdict: "SHIP", confidence: 0.55, actualPassed: false, failureNote: "skipped vitest run" },
      { goalId: "g2", verdict: "SHIP", confidence: 0.58, actualPassed: false, userRewound: true, failureNote: "unchecked import path" },
      { goalId: "g3", verdict: "SHIP", confidence: 0.88, actualPassed: true },
      { goalId: "g4", verdict: "SHIP", confidence: 0.54, actualPassed: false, failureNote: "no build output" },
      { goalId: "g5", verdict: "SHIP", confidence: 0.91, actualPassed: true },
      { goalId: "g6", verdict: "SHIP", confidence: 0.57, actualPassed: false },
      { goalId: "g7", verdict: "REVISE", confidence: 0.72, actualPassed: false },
      { goalId: "g8", verdict: "SHIP", confidence: 0.59, actualPassed: false },
      { goalId: "g9", verdict: "SHIP", confidence: 0.85, actualPassed: true },
      { goalId: "g10", verdict: "SHIP", confidence: 0.89, actualPassed: true },
    ];

    const calRes = runCriticRvdCalibration(storage, pairs, { baselineFloor: 0.5, minHoldoutGain: 0.05 });
    expect(calRes.activated).toBe(true);
    expect(calRes.calibration.confidenceFloor).toBeGreaterThanOrEqual(0.7);
    expect(calRes.calibration.holdoutGain).toBeGreaterThan(0.05);
    expect(calRes.calibration.rubricDeltas.length).toBeGreaterThanOrEqual(1);

    const active = getActiveCriticCalibration(storage);
    expect(active?.active).toBe(true);

    // Live Critic integration: system prompt receives calibrated rubric & confidence=0.58 SHIP is downgraded to REVISE!
    let receivedSystemPrompt = "";
    const fakeLlm = {
      model_id: "critic-test",
      chat: async (_msgs: any, _maxTok: any, _temp: any, sys: string) => {
        receivedSystemPrompt = sys;
        return {
          ok: true,
          value: {
            content: JSON.stringify({
              verdict: "SHIP",
              issues: [],
              evidence: ["looks fine"],
              confidence: 0.58,
            }),
          },
        };
      },
    };
    const verdict = await run_critic_review(
      fakeLlm,
      {
        goal_id: "g-live",
        description: "Fix parser bug",
        iteration: 1,
        max_iterations: 3,
        model_claim: { summary: "done" },
      },
      { mode: "enforce", timeout_ms: 5000, max_output_tokens: 512, storage },
    );
    expect(receivedSystemPrompt).toContain("Calibrated verification checklist");
    expect(verdict).not.toBeNull();
    expect(verdict!.verdict).toBe("REVISE");
    expect(verdict!.issues.some((i) => i.includes("below verified floor"))).toBe(true);
  });

  it("2. Bounded Meta-Harness blocks germline security keys, clamps bounds, and gates promotion on paired holdout", async () => {
    // Hard germline immutability block
    const forbidden = validateAndClampHarnessPolicy({
      sandboxDisabled: true,
      bypassGuardian: true,
      playbookMaxInjectTokens: 600,
    });
    expect(forbidden.ok).toBe(false);
    expect(forbidden.blockedKeys).toContain("sandboxDisabled");
    expect(forbidden.blockedKeys).toContain("bypassGuardian");

    // Clamping within safe bounds
    const saved = saveHarnessPolicy(storage, {
      memoryRetrievalTopK: 99,
      playbookMaxInjectTokens: 50,
      compactionThreshold: 0.99,
    });
    expect(saved.ok).toBe(true);
    expect(saved.policy.memoryRetrievalTopK).toBe(12);
    expect(saved.policy.playbookMaxInjectTokens).toBe(200);
    expect(saved.policy.compactionThreshold).toBe(0.9);
    expect(loadHarnessPolicy(storage).memoryRetrievalTopK).toBe(12);

    // Paired holdout: rejects if ANY regression occurs
    const regEval = await evaluateHarnessCandidate(
      storage,
      { playbookMaxInjectTokens: 500 },
      [{ caseId: "c1" }, { caseId: "c2" }],
      (pol, c) =>
        c.caseId === "c1"
          ? { ok: pol.playbookMaxInjectTokens <= 200, score: pol.playbookMaxInjectTokens <= 200 ? 0.9 : 0.2 }
          : { ok: true, score: 1.0 },
    );
    expect(regEval.promoted).toBe(false);
    expect(regEval.regressions).toBe(1);

    // Paired holdout: promotes cleanly when zero regressions & positive gain
    const goodEval = await evaluateHarnessCandidate(
      storage,
      { playbookMaxInjectTokens: 650, memoryRetrievalTopK: 8 },
      [{ caseId: "c1" }, { caseId: "c2" }],
      (pol) => ({
        ok: true,
        score: pol.playbookMaxInjectTokens === 650 ? 0.92 : 0.72,
      }),
    );
    expect(goodEval.promoted).toBe(true);
    expect(loadHarnessPolicy(storage).playbookMaxInjectTokens).toBe(650);
    expect(loadHarnessPolicy(storage).memoryRetrievalTopK).toBe(8);
  });

  it("3. Human Overview & Phase 3 HTTP endpoints expose zero academic jargon, support cascade revoke, RBC run, and 403 on germline violations", async () => {
    const ws = path.join(tmpDir, "ws-http");
    applyAndPersistPlaybookDeltas(
      storage,
      [
        {
          op: "ADD",
          section: "tool_strategies",
          precondition: "修改后端接口后",
          content: "优先运行局部单元测试验证无回归。",
          sourceSessionId: "sess-ui-1",
          initialAlpha: 6.0,
          initialBeta: 1.0,
        },
        {
          op: "ADD",
          section: "failure_guardrails",
          precondition: "PowerShell 终端",
          content: "使用分号而不是 && 拼接命令。",
          sourceSessionId: "sess-ui-2",
          initialAlpha: 2.0,
          initialBeta: 1.5,
        },
      ],
      { workspaceRoot: ws },
    );

    const overview = buildEvoHumanOverview(storage, { workspaceRoot: ws });
    expect(overview.summary.rememberedHabits).toBe(2);
    const serialized = JSON.stringify({ habits: overview.habits, repairs: overview.repairs });
    // Strict zero-jargon invariant on user-facing overview
    for (const banned of ["Pareto", "causalBeta", "RVD", "FGSE", "NO_OP", "PolicyKey"]) {
      expect(serialized).not.toContain(banned);
    }
    expect(overview.habits.some((h) => h.healthLabel === "实测有效")).toBe(true);

    const readBody = (r: any) => (typeof r.body === "string" ? JSON.parse(r.body) : r.body);

    // HTTP GET /api/evolution/overview
    const ovResp = await handle_evolution_overview(makeFakeRequest({ storage, workspace: ws }));
    expect(ovResp.status).toBe(200);
    const ovData = readBody(ovResp);
    expect(ovData.ok).toBe(true);
    expect(ovData.summary.rememberedHabits).toBe(2);

    // HTTP PUT /api/evolution/harness-policy rejects germline violation with 403
    const badHarness = await handle_evolution_set_harness_policy(
      makeFakeRequest({ storage, workspace: ws, body: { disable_sandbox: true } }),
    );
    expect(badHarness.status).toBe(403);

    // HTTP PUT + GET /api/evolution/harness-policy succeeds on bounded knob
    const okHarness = await handle_evolution_set_harness_policy(
      makeFakeRequest({ storage, workspace: ws, body: { playbookMaxInjectTokens: 820 } }),
    );
    expect(okHarness.status).toBe(200);
    const getHarness = await handle_evolution_get_harness_policy(makeFakeRequest({ storage, workspace: ws }));
    expect(readBody(getHarness).policy.playbookMaxInjectTokens).toBe(820);

    // HTTP POST /api/evolution/rbc/run
    const rbcResp = await handle_evolution_rbc_run(
      makeFakeRequest({ storage, workspace: ws, body: { numTrials: 12, applyDeprecation: false } }),
    );
    expect(rbcResp.status).toBe(200);
    expect(readBody(rbcResp).ok).toBe(true);

    // HTTP POST /api/evolution/revoke-session cascades and drops remembered habit count from 2 -> 1
    const revResp = await handle_evolution_revoke_session(
      makeFakeRequest({ storage, workspace: ws, body: { sourceKey: "sess-ui-1", reason: "user_revoke" } }),
    );
    expect(revResp.status).toBe(200);
    expect(readBody(revResp).report.counts.total).toBe(1);
    const ovAfter = buildEvoHumanOverview(storage, { workspaceRoot: ws });
    expect(ovAfter.summary.rememberedHabits).toBe(1);
    expect(ovAfter.summary.autoFilteredCount).toBe(1);
  });
});
