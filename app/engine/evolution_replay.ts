import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { Storage } from "./storage.js";
import {
  checkHarnessBudgetBeforeCall,
  configureHarnessBudget,
  getHarnessBudget,
  recordHarnessUsage,
  type HarnessBudgetCheckVerdict,
  type HarnessBudgetLimits,
  type SharedHarnessBudgetState,
} from "./harness_budget.js";

interface ReplayCase {
  id: string;
  input: string;
  expected: string;
}

export interface ReplaySuite {
  name: string;
  experienceRef: string;
  baselineSteps: string[];
  candidateSteps?: string[];
  train: ReplayCase[];
  holdout: ReplayCase[];
  digest: string;
}

export type ReplayCompletion = (
  steps: string[], input: string, expired: () => boolean,
) => Promise<{ content: string; tokens?: number } | null>;

const normalize = (text: string): string => text.normalize("NFC").replace(/\r\n/g, "\n").trim();

function isText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && Boolean(value.trim());
}

function isSteps(value: unknown): value is string[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= 10 && value.every((s) => isText(s, 800));
}

function isCases(value: unknown): value is ReplayCase[] {
  return Array.isArray(value) && value.length >= 2 && value.length <= 6 && value.every((c) =>
    c && isText(c.id, 100) && isText(c.input, 4000) && isText(c.expected, 2000),
  );
}

export function loadReplaySuite(workspace: string, file: string): ReplaySuite {
  if (!workspace || path.isAbsolute(file)) throw new Error("回放用例必须指定工作区内的相对路径");
  const root = fs.realpathSync.native(workspace);
  const target = fs.realpathSync.native(path.resolve(root, file));
  const relative = path.relative(root, target);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("回放用例必须位于当前工作区内");
  }
  const stat = fs.statSync(target);
  if (!stat.isFile() || stat.size > 64 * 1024) throw new Error("回放用例须为不超过 64 KiB 的文件");
  const source = fs.readFileSync(target, "utf8");
  const suite = JSON.parse(source.replace(/^\uFEFF/, ""));
  if (!suite || !isText(suite.name, 100) || !isText(suite.experienceRef, 150)
    || !isSteps(suite.baselineSteps) || (suite.candidateSteps !== undefined && !isSteps(suite.candidateSteps))
    || !isCases(suite.train) || !isCases(suite.holdout)) {
    throw new Error("回放需包含名称、成功经验引用、基线步骤，以及各 2–6 条训练与留出用例");
  }
  const cases = [...suite.train, ...suite.holdout];
  if (new Set(cases.map((c) => normalize(c.id))).size !== cases.length
    || new Set(cases.map((c) => normalize(c.input))).size !== cases.length) {
    throw new Error("训练与留出用例的 ID 和输入必须互异");
  }
  return { ...suite, digest: createHash("sha256").update(source).digest("hex") };
}

export async function compareReplaySteps(
  suite: ReplaySuite, candidate: string[], complete: ReplayCompletion, expired: () => boolean,
) {
  const evaluations = [];
  for (const split of ["train", "holdout"] as const) {
    for (const test of suite[split]) {
      if (expired()) return null;
      const baseline = await complete(suite.baselineSteps, test.input, expired);
      if (!baseline || expired()) return null;
      const revised = await complete(candidate, test.input, expired);
      if (!revised || expired()) return null;
      evaluations.push({
        id: test.id,
        split,
        baseline: normalize(baseline.content) === normalize(test.expected),
        candidate: normalize(revised.content) === normalize(test.expected),
        baselineTokens: baseline.tokens ?? null,
        candidateTokens: revised.tokens ?? null,
      });
    }
  }
  const regressions = evaluations.filter((test) => test.baseline && !test.candidate).length;
  const holdoutWins = evaluations.filter((test) => test.split === "holdout" && !test.baseline && test.candidate).length;
  return { evaluations, regressions, holdoutWins, improved: regressions === 0 && holdoutWins > 0 };
}

export interface BenchmarkVariant {
  id: string;
  steps: string[];
  promptContent?: string;
}

export interface SnapshotBenchmarkTask {
  id: string;
  prompt: string;
  setupSnapshot?: (snapshotDir: string) => Promise<void> | void;
  verifyArtifacts: (
    snapshotDir: string,
    execResult: Record<string, any>,
  ) => Promise<{ ok: boolean; detail?: string }> | { ok: boolean; detail?: string };
}

export interface SnapshotTaskExecContext {
  task: SnapshotBenchmarkTask;
  variant: BenchmarkVariant;
  role: "baseline" | "candidate";
  snapshotDir: string;
  storage: Storage;
  sessionId: string;
  budget: HarnessBudgetLimits;
  checkBudget: () => HarnessBudgetCheckVerdict;
  recordUsage: (delta: { tokens?: number; timeSeconds?: number; steps?: number }) => SharedHarnessBudgetState | null;
}

export interface SnapshotPairedBenchmarkOptions {
  workspaceRoot: string;
  budget: HarnessBudgetLimits;
  baselineVariant: BenchmarkVariant;
  candidateVariant: BenchmarkVariant;
  tasks: SnapshotBenchmarkTask[];
  executeTask: (ctx: SnapshotTaskExecContext) => Promise<Record<string, any>> | Record<string, any>;
}

export interface PairedBenchmarkCost {
  tokens: number;
  steps: number;
  timeSeconds: number;
}

export interface PairedBenchmarkVariantOutcome {
  execOk: boolean;
  verified: boolean;
  detail: string;
  budgetReason: string;
  tokens: number;
  steps: number;
  timeSeconds: number;
}

export interface PairedBenchmarkTaskComparison {
  id: string;
  baseline: PairedBenchmarkVariantOutcome;
  candidate: PairedBenchmarkVariantOutcome;
}

export interface PairedBenchmarkReport {
  baselineId: string;
  candidateId: string;
  tasksTotal: number;
  baselineSuccessRate: number;
  candidateSuccessRate: number;
  regressions: number;
  wins: number;
  baselineCost: PairedBenchmarkCost;
  candidateCost: PairedBenchmarkCost;
  eligibleForAutoPromotion: boolean;
  reason: string;
  taskResults: PairedBenchmarkTaskComparison[];
}

const SNAPSHOT_EXCLUDED_DIRS = new Set([
  ".git",
  "node_modules",
  "_local",
  "release",
  "dist",
  "dist-electron",
  "backups",
  ".ovolve",
]);

function _cloneWorkspaceSnapshot(srcRoot: string, destRoot: string): void {
  if (!srcRoot || !fs.existsSync(srcRoot)) return;
  const srcCanon = fs.realpathSync.native(srcRoot);
  fs.cpSync(srcCanon, destRoot, {
    recursive: true,
    force: true,
    filter: (sourcePath) => {
      const rel = path.relative(srcCanon, sourcePath);
      if (!rel) return true;
      const firstSeg = rel.split(path.sep)[0];
      return !SNAPSHOT_EXCLUDED_DIRS.has(firstSeg);
    },
  });
}

async function _runSingleVariantSnapshot(opts: {
  workspaceRoot: string;
  budget: HarnessBudgetLimits;
  task: SnapshotBenchmarkTask;
  variant: BenchmarkVariant;
  role: "baseline" | "candidate";
  executeTask: SnapshotPairedBenchmarkOptions["executeTask"];
}): Promise<PairedBenchmarkVariantOutcome> {
  const snapDir = fs.mkdtempSync(path.join(os.tmpdir(), `ovolve-bench-${opts.role}-snap-`));
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), `ovolve-bench-${opts.role}-db-`));
  let storage: Storage | null = null;
  try {
    _cloneWorkspaceSnapshot(opts.workspaceRoot, snapDir);
    if (opts.task.setupSnapshot) {
      await opts.task.setupSnapshot(snapDir);
    }
    storage = new Storage(dbDir);
    const sessionId = `bench-${opts.role}-${opts.task.id}`;
    configureHarnessBudget(storage, sessionId, opts.budget);

    const execRes = await opts.executeTask({
      task: opts.task,
      variant: opts.variant,
      role: opts.role,
      snapshotDir: snapDir,
      storage,
      sessionId,
      budget: opts.budget,
      checkBudget: () => checkHarnessBudgetBeforeCall(storage!, sessionId),
      recordUsage: (delta) => recordHarnessUsage(storage!, sessionId, delta),
    });

    const budgetState = getHarnessBudget(storage, sessionId);
    const tokens = budgetState?.tokensUsed ?? 0;
    const steps = budgetState?.stepsUsed ?? 0;
    const timeSeconds = budgetState?.timeUsedSeconds ?? 0;
    const budgetPaused = budgetState?.status === "paused";
    const overToken = (opts.budget.tokenBudget ?? 0) > 0 && tokens > (opts.budget.tokenBudget ?? 0);
    const overStep = (opts.budget.stepBudget ?? 0) > 0 && steps > (opts.budget.stepBudget ?? 0);
    const overTime = (opts.budget.timeBudgetSeconds ?? 0) > 0 && timeSeconds > (opts.budget.timeBudgetSeconds ?? 0);
    const budgetReason = budgetPaused
      ? budgetState?.pauseReason || "paused_budget"
      : overToken
        ? "token_budget_exhausted"
        : overStep
          ? "step_budget_exhausted"
          : overTime
            ? "time_budget_exhausted"
            : "";

    const execOk = Boolean(execRes?.ok) && !budgetReason;
    const verifiedRes = execOk
      ? await opts.task.verifyArtifacts(snapDir, execRes || {})
      : { ok: false, detail: budgetReason || String(execRes?.reason || "variant execution failed") };

    return {
      execOk,
      verified: execOk && Boolean(verifiedRes.ok),
      detail: String(verifiedRes.detail || ""),
      budgetReason,
      tokens,
      steps,
      timeSeconds,
    };
  } finally {
    try {
      storage?.close();
    } catch {
      // ignore
    }
    for (const dir of [snapDir, dbDir]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch {
        // ignore
      }
    }
  }
}

export async function runSnapshotPairedBenchmark(
  opts: SnapshotPairedBenchmarkOptions,
): Promise<PairedBenchmarkReport> {
  const taskResults: PairedBenchmarkTaskComparison[] = [];
  for (const task of opts.tasks) {
    const baseline = await _runSingleVariantSnapshot({
      workspaceRoot: opts.workspaceRoot,
      budget: opts.budget,
      task,
      variant: opts.baselineVariant,
      role: "baseline",
      executeTask: opts.executeTask,
    });
    const candidate = await _runSingleVariantSnapshot({
      workspaceRoot: opts.workspaceRoot,
      budget: opts.budget,
      task,
      variant: opts.candidateVariant,
      role: "candidate",
      executeTask: opts.executeTask,
    });
    taskResults.push({ id: task.id, baseline, candidate });
  }

  const tasksTotal = taskResults.length;
  const baselinePassed = taskResults.filter((r) => r.baseline.verified).length;
  const candidatePassed = taskResults.filter((r) => r.candidate.verified).length;
  const baselineSuccessRate = tasksTotal > 0 ? baselinePassed / tasksTotal : 0;
  const candidateSuccessRate = tasksTotal > 0 ? candidatePassed / tasksTotal : 0;
  const regressions = taskResults.filter((r) => r.baseline.verified && !r.candidate.verified).length;
  const wins = taskResults.filter((r) => !r.baseline.verified && r.candidate.verified).length;

  const baselineCost: PairedBenchmarkCost = {
    tokens: taskResults.reduce((sum, r) => sum + r.baseline.tokens, 0),
    steps: taskResults.reduce((sum, r) => sum + r.baseline.steps, 0),
    timeSeconds: Number(taskResults.reduce((sum, r) => sum + r.baseline.timeSeconds, 0).toFixed(4)),
  };
  const candidateCost: PairedBenchmarkCost = {
    tokens: taskResults.reduce((sum, r) => sum + r.candidate.tokens, 0),
    steps: taskResults.reduce((sum, r) => sum + r.candidate.steps, 0),
    timeSeconds: Number(taskResults.reduce((sum, r) => sum + r.candidate.timeSeconds, 0).toFixed(4)),
  };

  const strictlyHigherSuccess = candidateSuccessRate > baselineSuccessRate;
  const equalSuccessLowerCost =
    candidateSuccessRate === baselineSuccessRate &&
    candidateSuccessRate > 0 &&
    candidateCost.tokens < baselineCost.tokens &&
    candidateCost.steps <= baselineCost.steps;
  const eligibleForAutoPromotion =
    tasksTotal > 0 && regressions === 0 && (strictlyHigherSuccess || equalSuccessLowerCost);

  let reason = "ok";
  if (tasksTotal === 0) {
    reason = "没有可执行的工作区快照对照任务";
  } else if (regressions > 0) {
    reason = `候选出现 ${regressions} 条工作区快照对照回归，禁止自动晋升`;
  } else if (!eligibleForAutoPromotion) {
    reason = "候选在相同快照与预算下未超越基线成功率，也未在同等成功下降低成本";
  } else if (strictlyHigherSuccess) {
    reason = `候选工作区快照成功率 ${baselinePassed}/${tasksTotal} -> ${candidatePassed}/${tasksTotal}，无回归`;
  } else {
    reason = `候选同等成功且 Token 成本下降 (${baselineCost.tokens} -> ${candidateCost.tokens})`;
  }

  return {
    baselineId: opts.baselineVariant.id,
    candidateId: opts.candidateVariant.id,
    tasksTotal,
    baselineSuccessRate,
    candidateSuccessRate,
    regressions,
    wins,
    baselineCost,
    candidateCost,
    eligibleForAutoPromotion,
    reason,
    taskResults,
  };
}
