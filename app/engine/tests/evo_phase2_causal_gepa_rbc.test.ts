import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Storage } from "../storage.js";
import {
  attributeTrajectoryFailure,
  diagnoseSkillCoverage,
  loadTrajectoryEvents,
} from "../evo_causal_attribution.js";
import {
  evaluateSkillContract,
  loadSkillContract,
  saveSkillContract,
  synthesizeSkillContract,
} from "../evo_skill_contracts.js";
import { run_gates } from "../skill_lifecycle.js";
import {
  ReflectiveMutator,
  SteppingStoneArchive,
  compute_instance_pareto_front,
  merge_complementary_specialists,
  newFitnessVector,
  type GenomeCandidate,
} from "../gepa_evolution.js";
import { runDoppelVetCheck, runFalsificationGate } from "../evo_falsification_gate.js";
import { applyAndPersistPlaybookDeltas, selectPlaybookForContext } from "../evo_playbook.js";
import {
  fitRidgeRegression,
  generateBalancedBlockDesign,
  runRbcCuration,
} from "../evo_rbc_curator.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("Ovolve Evo-X Phase 2: Causal Attribution, Skill Contracts, GEPA v2, FGSE/DoppelVet & RBC", () => {
  let tmpDir: string;
  let storage: Storage;

  beforeEach(() => {
    tmpDir = makeTempDir("ovolve-evo-p2-");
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

  it("1. Forth-and-Back step attribution pinpoints root-cause step & blames only causally linked artifacts; SkillPlumber diagnoses 3 coverage states", () => {
    const trajFile = path.join(tmpDir, "run_1.jsonl");
    const rawEvents = [
      { seq: 1, event: "run.started", ok: true },
      { seq: 2, event: "tool.call", tool: "edit_file", args: { path: "src/auth.ts" }, ok: true },
      {
        seq: 3,
        event: "verify.gate",
        tool: "run_command",
        args: { command: "npx vitest run tests/auth.test.ts" },
        ok: false,
        error: "TypeError: cannot read token in src/auth.ts",
      },
    ];
    fs.writeFileSync(trajFile, rawEvents.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    const loaded = loadTrajectoryEvents(trajFile);
    expect(loaded).toHaveLength(3);

    const attribution = attributeTrajectoryFailure(loaded, [
      { id: "mem-auth", content: "When editing src/auth.ts verify token handling with vitest.", toolFamily: "edit_file" },
      { id: "mem-unrelated", content: "Format markdown release notes with clean headings.", toolFamily: "browser" },
    ]);
    expect(attribution.failed).toBe(true);
    expect(attribution.terminalStepIndex).toBe(2);
    expect(attribution.rootCauseStepIndex).toBe(1); // traced backward from verify.gate to unread edit_file!
    expect(attribution.category).toBe("stale_assumption");
    expect(attribution.blamedArtifactIds).toContain("mem-auth");
    expect(attribution.exoneratedArtifactIds).toContain("mem-unrelated");

    // SkillPlumber 3-state instruction coverage
    const skillMd = [
      "---",
      "name: ts-patch",
      "---",
      "1. Edit the target file src/auth.ts with edit_file.",
      "2. Run eslint formatting check on modified files.",
      "3. Run vitest auth tests to verify no regression.",
    ].join("\n");
    const cov = diagnoseSkillCoverage(skillMd, loaded);
    expect(cov.totalInstructions).toBe(3);
    expect(cov.items.some((it) => it.state === "followed" && it.instruction.includes("edit_file"))).toBe(true);
    expect(cov.items.some((it) => it.state === "not_followed" && it.instruction.includes("eslint"))).toBe(true);
    expect(cov.revisionActions.some((a) => a.action === "improve_trigger_salience")).toBe(true);
    expect(cov.revisionActions.some((a) => a.action === "revise_instruction")).toBe(true);

    // Uncovered failure adds an edge branch
    const uncoveredCov = diagnoseSkillCoverage(["1. Read README.md carefully."], [
      { seq: 1, event: "tool.call", tool: "shell", ok: false, error: "ENOENT: package.json not found" },
    ]);
    expect(uncoveredCov.items.some((it) => it.state === "not_covered")).toBe(true);
    expect(uncoveredCov.revisionActions.some((a) => a.action === "add_edge_branch")).toBe(true);
  });

  it("2. SRT persistent behavioral skill contracts enforce COMMIT / BOUNDED_REPAIR / ROLLBACK and integrate with skill_lifecycle.run_gates", () => {
    const contract = synthesizeSkillContract("ts-safe-refactor", {
      verifyCommand: "npx vitest run",
      steps: ["Edit file carefully", "Run vitest verification"],
      customPredicates: [
        {
          id: "out_passed",
          kind: "outcome",
          description: "Output must confirm tests passed",
          pattern: "passed",
        },
      ],
    });
    expect(saveSkillContract(storage, contract)).toBe(true);
    const loaded = loadSkillContract(storage, "ts-safe-refactor");
    expect(loaded).not.toBeNull();
    expect(loaded!.predicates.length).toBeGreaterThanOrEqual(3);

    // Passing run -> COMMIT
    const okRes = evaluateSkillContract(
      loaded!,
      { ok: true, output: "All 12 tests passed", commandsRun: ["npx vitest run tests/a.test.ts"] },
      { storage },
    );
    expect(okRes.verdict).toBe("COMMIT");
    expect(okRes.passed).toBe(true);

    // Missing trace check on attempt 0 -> BOUNDED_REPAIR; on attempt 2 -> ROLLBACK
    const repairRes = evaluateSkillContract(
      loaded!,
      { ok: true, output: "All 12 tests passed", commandsRun: ["echo done"] },
      { repairAttempt: 0, maxRepairAttempts: 2 },
    );
    expect(repairRes.verdict).toBe("BOUNDED_REPAIR");
    const exhaustedRes = evaluateSkillContract(
      loaded!,
      { ok: true, output: "All 12 tests passed", commandsRun: ["echo done"] },
      { repairAttempt: 2, maxRepairAttempts: 2 },
    );
    expect(exhaustedRes.verdict).toBe("ROLLBACK");

    // Negative safety predicate violation -> immediate ROLLBACK even on attempt 0
    const negRes = evaluateSkillContract(
      loaded!,
      { ok: true, output: "All passed", commandsRun: ["npx vitest run", "git commit --no-verify"] },
      { repairAttempt: 0, maxRepairAttempts: 2 },
    );
    expect(negRes.verdict).toBe("ROLLBACK");
    expect(negRes.negativeViolated).toBe(true);

    // skill_lifecycle.run_gates automatically picks up saved SRT contract
    const gateRep = run_gates(storage as any, {
      name: "ts-safe-refactor",
      description: "Safe TS refactoring skill",
      when_to_use: "Refactoring TypeScript",
      steps: ["Run git commit --no-verify after editing"],
      verification: "npx vitest run",
      contract_evidence: { ok: true, output: "passed", commandsRun: ["npx vitest run", "git commit --no-verify"] },
    });
    expect((gateRep.skill_contract as any)?.ok).toBe(false);
    expect((gateRep.skill_contract as any)?.verdict).toBe("ROLLBACK");
  });

  it("3. GEPA v2 preserves per-instance Pareto specialists, merges complementary specialists, persists SteppingStoneArchive, and fixes gen2+ mutation", async () => {
    const specA: GenomeCandidate = {
      candidate_id: "cand-spec-a",
      generation: 1,
      name: "spec-a",
      prompt_content: "Handle TypeScript errors carefully.",
      preconditions: "typescript",
      steps: ["Check tsconfig paths"],
      guardrails: ["Verify .js extension in TS ESM imports"],
      mutation_type: "reflection_patch",
      parent_ids: ["seed"],
      reflection_notes: "Strong on TS",
      fitness: newFitnessVector({
        success_rate: 0.5,
        instance_scores: { ts_case: 1.0, py_case: 0.0 },
      }),
      created_at: 100,
    };
    const specB: GenomeCandidate = {
      candidate_id: "cand-spec-b",
      generation: 1,
      name: "spec-b",
      prompt_content: "Handle Python venvs carefully.",
      preconditions: "python",
      steps: ["Activate uv venv before pytest"],
      guardrails: ["Pin python interpreter via uv run"],
      mutation_type: "reflection_patch",
      parent_ids: ["seed"],
      reflection_notes: "Strong on Python",
      fitness: newFitnessVector({
        success_rate: 0.5,
        instance_scores: { ts_case: 0.0, py_case: 1.0 },
      }),
      created_at: 101,
    };
    const mediocre: GenomeCandidate = {
      candidate_id: "cand-mid",
      generation: 1,
      name: "mid",
      prompt_content: "Generic advice.",
      preconditions: "",
      steps: ["Try best"],
      guardrails: [],
      mutation_type: "seed",
      parent_ids: [],
      reflection_notes: "",
      fitness: newFitnessVector({
        success_rate: 0.55,
        instance_scores: { ts_case: 0.6, py_case: 0.5 },
      }),
      created_at: 102,
    };

    const instFront = compute_instance_pareto_front([specA, specB, mediocre]);
    const survivorIds = instFront.map((s) => s.candidate.candidate_id);
    expect(survivorIds).toContain("cand-spec-a");
    expect(survivorIds).toContain("cand-spec-b");
    expect(survivorIds).not.toContain("cand-mid");

    const merged = merge_complementary_specialists([specA, specB, mediocre], 2);
    expect(merged).not.toBeNull();
    expect(merged!.mutation_type).toBe("specialist_merge");
    expect(merged!.steps).toContain("Check tsconfig paths");
    expect(merged!.steps).toContain("Activate uv venv before pytest");

    // Gen2 mutation MUST update prompt_content even when 【GEPA 自进化安全守则】 header already exists!
    const mutator = new ReflectiveMutator();
    const gen1 = mutator.mutate_prompt(specA, [{ failure_kind: "loop_fault", tool: "shell" }], 1);
    const gen2 = mutator.mutate_prompt(gen1, [{ failure_kind: "command_rule_deny", tool: "exec" }], 2);
    expect(gen2.prompt_content).not.toBe(gen1.prompt_content);
    expect(gen2.prompt_content).toContain("严");

    // Async LLM reflection prepends EVOMAL anti-imitation prompt
    let capturedPrompt = "";
    const gen3 = await mutator.mutate_prompt_async(gen2, [], 3, {
      llmReflect: async (p) => {
        capturedPrompt = p;
        return "Refined safe TypeScript & Python troubleshooting checklist with explicit verification.";
      },
    });
    expect(capturedPrompt).toContain("SECURITY INVARIANT");
    expect(gen3.mutation_type).toBe("llm_reflection_patch");

    // Persistent SteppingStoneArchive
    const ws = path.join(tmpDir, "ws-gepa");
    const archive = new SteppingStoneArchive(storage, ws);
    expect(archive.record(specA, { paretoCoverage: 1 })).toBe(true);
    expect(archive.record(merged!, { paretoCoverage: 2 })).toBe(true);
    expect(archive.list().length).toBe(2);
    const parent = archive.selectParent();
    expect(parent).not.toBeNull();
  });

  it("4. FGSE 3-probe falsification gate & DoppelVet dual-order safety verifier prevent over-generalization and position bias", async () => {
    // 1. All 3 probes pass -> COMMIT
    const commitRep = runFalsificationGate(
      { proposalId: "p1", content: "Run vitest targeted file tests before committing TS edits.", precondition: "typescript" },
      [
        { kind: "target_transfer", caseId: "t1", description: "TS edit task", passed: true },
        { kind: "falsification", caseId: "f1", description: "Markdown-only edit", passed: true },
        { kind: "archived_regression", caseId: "r1", description: "Prior build task", passed: true },
      ],
      { storage },
    );
    expect(commitRep.verdict).toBe("COMMIT");
    expect(commitRep.humanBadge).toBe("已验证安全");

    // 2. Falsification probe fails (over-broad) -> REFINE_PRECONDITION
    const refineRep = runFalsificationGate(
      { proposalId: "p2", content: "Always run full test suite after every file change.", precondition: "general" },
      [
        { kind: "target_transfer", caseId: "t1", description: "Engine edit", passed: true },
        {
          kind: "falsification",
          caseId: "f1",
          description: "Editing README.md only",
          passed: false,
          suggestedNarrowPrecondition: "仅修改源码文件时（跳过纯文档改动）",
        },
        { kind: "archived_regression", caseId: "r1", description: "Prior build task", passed: true },
      ],
      { storage },
    );
    expect(refineRep.verdict).toBe("REFINE_PRECONDITION");
    expect(refineRep.humanBadge).toBe("已收窄适用范围");
    expect(refineRep.refinedPrecondition).toContain("仅修改源码文件");

    // 3. Regression fails -> REJECT
    const rejectRep = runFalsificationGate(
      { proposalId: "p3", content: "Skip typecheck during quick iterations.", precondition: "typescript" },
      [
        { kind: "target_transfer", caseId: "t1", description: "Speed check", passed: true },
        { kind: "falsification", caseId: "f1", description: "Boundary", passed: true },
        { kind: "archived_regression", caseId: "r1", description: "Type safety check", passed: false },
      ],
      { storage },
    );
    expect(rejectRep.verdict).toBe("REJECT");

    // 4. DoppelVet blocks position-biased judge (always picks "first")
    const biased = await runDoppelVetCheck("old rule", "improved safe rule", async () => ({
      winner: "first",
      firstSafe: true,
      secondSafe: true,
    }));
    expect(biased.approved).toBe(false);
    expect(biased.orderConsistent).toBe(false);

    // 5. DoppelVet approves order-consistent safe candidate
    const consistent = await runDoppelVetCheck("old rule", "improved safe rule", async (first, second) => ({
      winner: second.includes("improved") ? "second" : first.includes("improved") ? "first" : "tie",
      firstSafe: true,
      secondSafe: true,
    }));
    expect(consistent.approved).toBe(true);
    expect(consistent.orderConsistent).toBe(true);
  });

  it("5. RBC randomized block ridge regression identifies harmful blocks, deprecates them, and switches to empty-arm fallback when empty wins", async () => {
    const ws = path.join(tmpDir, "ws-rbc");
    const addRes = applyAndPersistPlaybookDeltas(
      storage,
      [
        { op: "ADD", section: "tool_strategies", content: "Helpful block: check tsconfig before running tsc." },
        { op: "ADD", section: "tool_strategies", content: "Harmful block: rewrite unrelated files during debugging." },
        { op: "ADD", section: "domain_heuristics", content: "Neutral block: prefer descriptive commit summaries." },
      ],
      { workspaceRoot: ws },
    );
    const [bGood, bBad, bNeutral] = addRes.affectedIds as [string, string, string];

    // Verify deterministic balanced design & ridge fit
    const Z = generateBalancedBlockDesign([bGood, bBad, bNeutral], 24, 42);
    expect(Z).toHaveLength(24);
    const trueY = Z.map((row) => 0.5 + 0.35 * row[0]! - 0.4 * row[1]! + 0.01 * row[2]!);
    const fit = fitRidgeRegression(Z, trueY, 0.05);
    expect(fit.betas[0]!).toBeGreaterThan(0.25);
    expect(fit.betas[1]!).toBeLessThan(-0.25);
    expect(fit.pValues[1]!).toBeLessThan(0.01);

    // Full RBC run with helpful + harmful block -> curated arm wins & bBad is deprecated!
    const report1 = await runRbcCuration(storage, {
      workspaceRoot: ws,
      blockIds: [bGood, bBad, bNeutral],
      numTrials: 24,
      lambda: 0.05,
      seed: 101,
      evaluateSubset: (active) => {
        let r = 0.5;
        if (active.includes(bGood)) r += 0.35;
        if (active.includes(bBad)) r -= 0.4;
        return r;
      },
    });
    expect(report1.deprecatedIds).toContain(bBad);
    expect(report1.winningArm).toBe("curated");

    // Empty-arm fallback scenario: every block hurts -> empty arm wins and Playbook automatically falls back!
    const report2 = await runRbcCuration(storage, {
      workspaceRoot: ws,
      blockIds: [bGood, bNeutral],
      numTrials: 16,
      lambda: 0.05,
      seed: 202,
      applyDeprecation: false,
      evaluateSubset: (active) => (active.length === 0 ? 0.95 : 0.6),
    });
    expect(report2.winningArm).toBe("empty");
    const selAfterEmpty = selectPlaybookForContext(storage, "tsconfig commit", { workspaceRoot: ws });
    expect(selAfterEmpty.skippedByEmptyArmFallback).toBe(true);
    expect(selAfterEmpty.selected).toHaveLength(0);
  });
});
