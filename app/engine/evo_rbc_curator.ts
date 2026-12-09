/**
 * evo_rbc_curator.ts — Randomized Block Causal Curation (RBC) + 3-Arm Playbook Competition.
 *
 * Grounded in:
 * - RBC: "Randomized Block Curation: Causal Credit Assignment for Context Playbooks"
 *   (arXiv:2610.18427, Oct 2026)
 *
 * Capabilities:
 * 1. Deterministic Mulberry32 PRNG generating a balanced 0/1 block inclusion design matrix Z.
 * 2. Zero-dependency Gauss-Jordan ridge regression solver:
 *      beta_hat = (Z^T Z + lambda * I)^{-1} Z^T y
 *    with standard errors, t-statistics, and normal-approx two-sided p-values.
 * 3. Writes `causal_beta` and `causal_p_value` onto `evo_playbook_bullets` and emits
 *    `DEPRECATE` deltas for blocks with statistically significant negative causal effect.
 * 4. Runs a 3-arm competition (`curated` vs `full` vs `empty` playbook baseline), persisting
 *    the experiment to `evo_rbc_experiments` and saving `rbc_active_arm:<ws>` in `evo_kv` so
 *    `evo_playbook.ts` automatically falls back to empty-baseline whenever playbooks hurt!
 */

import * as crypto from "node:crypto";
import {
  type PlaybookDeltaOp,
  applyAndPersistPlaybookDeltas,
  updatePlaybookCausalStats,
} from "./evo_playbook.js";

export type RbcArm = "curated" | "full" | "empty";

export interface RbcBlockEstimate {
  blockId: string;
  beta: number;
  stdError: number;
  tStat: number;
  pValue: number;
  verdict: "keep" | "neutral" | "deprecate";
}

export interface RbcArmScore {
  arm: RbcArm;
  meanReward: number;
  blockIds: string[];
}

export interface RbcExperimentReport {
  experimentId: string;
  workspaceRoot: string;
  numTrials: number;
  lambda: number;
  estimates: RbcBlockEstimate[];
  deprecatedIds: string[];
  armScores: RbcArmScore[];
  winningArm: RbcArm;
  createdAt: number;
}

/** Deterministic Mulberry32 PRNG for reproducible experimental designs. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generates a balanced 0/1 block inclusion design matrix (numTrials x numBlocks)
 * ensuring every block is toggled ON in approximately half the trials.
 */
export function generateBalancedBlockDesign(
  blockIds: readonly string[],
  numTrials: number,
  seed = 20261209,
): number[][] {
  const n = Math.max(2, Math.trunc(numTrials));
  const p = blockIds.length;
  if (p === 0) return Array.from({ length: n }, () => []);

  const rng = mulberry32(seed);
  const cols: number[][] = [];
  const half = Math.max(1, Math.floor(n / 2));

  for (let j = 0; j < p; j++) {
    const col = Array.from({ length: n }, (_, i) => (i < half ? 1 : 0));
    // Fisher-Yates shuffle per column for orthogonal-ish randomized balance
    for (let i = n - 1; i > 0; i--) {
      const k = Math.floor(rng() * (i + 1));
      const tmp = col[i]!;
      col[i] = col[k]!;
      col[k] = tmp;
    }
    cols.push(col);
  }

  return Array.from({ length: n }, (_, row) => cols.map((c) => c[row]!));
}

/** Abramowitz & Stegun error function approximation for two-sided normal p-value. */
function _erfcApprox(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const ans =
    t *
    Math.exp(
      -z * z -
        1.26551223 +
        t *
          (1.00002368 +
            t *
              (0.37409196 +
                t *
                  (0.09678418 +
                    t *
                      (-0.18628806 +
                        t *
                          (0.27886807 +
                            t *
                              (-1.13520398 +
                                t *
                                  (1.48851587 +
                                    t * (-0.82215223 + t * 0.17087277)))))))),
    );
  return x >= 0 ? ans : 2 - ans;
}

function _twoSidedPValue(tStat: number): number {
  const p = _erfcApprox(Math.abs(tStat) / Math.SQRT2);
  return Number(Math.max(0, Math.min(1, p)).toFixed(6));
}

/** Invert a small symmetric positive-definite matrix via Gauss-Jordan with partial pivoting. */
function _invertMatrix(mat: number[][]): number[][] {
  const n = mat.length;
  const aug = mat.map((row, i) => [
    ...row,
    ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)),
  ]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(aug[col]![col]!);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(aug[r]![col]!);
      if (v > maxVal) {
        maxVal = v;
        pivotRow = r;
      }
    }
    if (pivotRow !== col) {
      const tmp = aug[col]!;
      aug[col] = aug[pivotRow]!;
      aug[pivotRow] = tmp;
    }
    const pivot = Math.abs(aug[col]![col]!) < 1e-12 ? 1e-12 : aug[col]![col]!;
    for (let j = 0; j < 2 * n; j++) aug[col]![j]! /= pivot;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = aug[r]![col]!;
      if (factor === 0) continue;
      for (let j = 0; j < 2 * n; j++) {
        aug[r]![j]! -= factor * aug[col]![j]!;
      }
    }
  }

  return aug.map((row) => row.slice(n));
}

export interface RidgeFitResult {
  intercept: number;
  betas: number[];
  stdErrors: number[];
  tStats: number[];
  pValues: number[];
  residualVariance: number;
}

/**
 * Fits ridge regression with an unpenalized intercept column `[1, Z]`:
 *   theta = (X^T X + diag(0, lambda, ..., lambda))^{-1} X^T y
 */
export function fitRidgeRegression(
  Z: readonly (readonly number[])[],
  y: readonly number[],
  lambda = 0.25,
): RidgeFitResult {
  const n = Z.length;
  const p = n > 0 ? Z[0]!.length : 0;
  if (n === 0 || p === 0) {
    return {
      intercept: n > 0 ? y.reduce((a, b) => a + b, 0) / n : 0,
      betas: [],
      stdErrors: [],
      tStats: [],
      pValues: [],
      residualVariance: 0,
    };
  }

  const d = p + 1;
  const X = Z.map((row) => [1, ...row]);

  // X^T X + Lambda
  const XtX: number[][] = Array.from({ length: d }, () => Array(d).fill(0));
  const Xty: number[] = Array(d).fill(0);
  for (let i = 0; i < n; i++) {
    const xi = X[i]!;
    const yi = y[i] ?? 0;
    for (let a = 0; a < d; a++) {
      Xty[a]! += xi[a]! * yi;
      for (let b = 0; b < d; b++) {
        XtX[a]![b]! += xi[a]! * xi[b]!;
      }
    }
  }
  for (let j = 1; j < d; j++) {
    XtX[j]![j]! += Math.max(1e-6, lambda);
  }

  const inv = _invertMatrix(XtX);
  const theta = inv.map((row) => row.reduce((acc, v, j) => acc + v * Xty[j]!, 0));

  // Residual variance
  let sse = 0;
  for (let i = 0; i < n; i++) {
    const pred = X[i]!.reduce((acc, v, j) => acc + v * theta[j]!, 0);
    const err = (y[i] ?? 0) - pred;
    sse += err * err;
  }
  const df = Math.max(1, n - d);
  const sigma2 = Math.max(1e-6, sse / df);

  const betas: number[] = [];
  const stdErrors: number[] = [];
  const tStats: number[] = [];
  const pValues: number[] = [];
  for (let j = 1; j < d; j++) {
    const beta = theta[j]!;
    const se = Math.sqrt(Math.max(1e-8, sigma2 * Math.max(1e-8, inv[j]![j]!)));
    const t = beta / se;
    betas.push(Number(beta.toFixed(5)));
    stdErrors.push(Number(se.toFixed(5)));
    tStats.push(Number(t.toFixed(4)));
    pValues.push(_twoSidedPValue(t));
  }

  return {
    intercept: Number(theta[0]!.toFixed(5)),
    betas,
    stdErrors,
    tStats,
    pValues,
    residualVariance: Number(sigma2.toFixed(6)),
  };
}

function _getMemDb(storage: any): any {
  if (!storage) return null;
  if (typeof storage._db === "function") return storage._db("memory");
  if (storage.dbs?.get) return storage.dbs.get("memory");
  if (storage._dbs?.get) return storage._dbs.get("memory");
  return null;
}

function _runSql(db: any, sql: string, params: unknown[] = []): void {
  if (!db) return;
  if (typeof db.prepare === "function") db.prepare(sql).run(...params);
  else db.execute(sql, params);
}

function _commit(db: any): void {
  if (db && typeof db.commit === "function") db.commit();
}

export type SubsetEvaluator = (activeBlockIds: string[]) => Promise<number> | number;

/**
 * Full RBC Causal Curation + 3-Arm Competition (`curated` vs `full` vs `empty` baseline).
 */
export async function runRbcCuration(
  storage: any,
  opts: {
    workspaceRoot?: string;
    blockIds: readonly string[];
    evaluateSubset: SubsetEvaluator;
    numTrials?: number;
    lambda?: number;
    seed?: number;
    harmfulBetaThreshold?: number;
    alpha?: number;
    applyDeprecation?: boolean;
  },
): Promise<RbcExperimentReport> {
  const workspaceRoot = opts.workspaceRoot || "";
  const blockIds = [...opts.blockIds];
  const numTrials = Math.max(blockIds.length + 4, opts.numTrials ?? 16);
  const lambda = opts.lambda ?? 0.25;
  const seed = opts.seed ?? 20261209;
  const harmfulBetaThreshold = opts.harmfulBetaThreshold ?? -0.05;
  const alpha = opts.alpha ?? 0.1;

  // 1. Randomized block design trials
  const Z = generateBalancedBlockDesign(blockIds, numTrials, seed);
  const y: number[] = [];
  for (let i = 0; i < Z.length; i++) {
    const active = blockIds.filter((_, j) => Z[i]![j] === 1);
    y.push(Number(await opts.evaluateSubset(active)));
  }

  // 2. Ridge regression causal credit assignment
  const fit = fitRidgeRegression(Z, y, lambda);
  const estimates: RbcBlockEstimate[] = blockIds.map((blockId, idx) => {
    const beta = fit.betas[idx] ?? 0;
    const stdError = fit.stdErrors[idx] ?? 1;
    const tStat = fit.tStats[idx] ?? 0;
    const pValue = fit.pValues[idx] ?? 1;
    const verdict: RbcBlockEstimate["verdict"] =
      beta < harmfulBetaThreshold && pValue <= alpha
        ? "deprecate"
        : beta > Math.abs(harmfulBetaThreshold) && pValue <= alpha
          ? "keep"
          : "neutral";
    return { blockId, beta, stdError, tStat, pValue, verdict };
  });

  const deprecatedIds = estimates.filter((e) => e.verdict === "deprecate").map((e) => e.blockId);
  const curatedIds = blockIds.filter((id) => !deprecatedIds.includes(id));

  // 3. 3-Arm Competition: curated vs full vs empty playbook baseline!
  const [curatedReward, fullReward, emptyReward] = await Promise.all([
    opts.evaluateSubset(curatedIds),
    opts.evaluateSubset(blockIds),
    opts.evaluateSubset([]),
  ]);

  const armScores: RbcArmScore[] = [
    { arm: "curated", meanReward: Number(Number(curatedReward).toFixed(4)), blockIds: curatedIds },
    { arm: "full", meanReward: Number(Number(fullReward).toFixed(4)), blockIds },
    { arm: "empty", meanReward: Number(Number(emptyReward).toFixed(4)), blockIds: [] },
  ];

  // Parsimony & Empty-Playbook Baseline Rule (arXiv:2610.18427):
  // If empty equals or outperforms both curated and full (or curation pruned all blocks), select "empty".
  let winningArm: RbcArm = "curated";
  if (
    curatedIds.length === 0 ||
    (emptyReward >= curatedReward - 1e-6 && emptyReward >= fullReward - 1e-6)
  ) {
    winningArm = "empty";
  } else if (fullReward > curatedReward + 1e-6 && fullReward > emptyReward + 1e-6) {
    winningArm = "full";
  } else {
    winningArm = "curated";
  }

  // 4. Persist causal stats, optional deprecations, experiment log, and active arm in evo_kv
  const now = Math.floor(Date.now() / 1000);
  const experimentId = `rbc_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const report: RbcExperimentReport = {
    experimentId,
    workspaceRoot,
    numTrials,
    lambda,
    estimates,
    deprecatedIds,
    armScores,
    winningArm,
    createdAt: now,
  };

  if (storage) {
    try {
      updatePlaybookCausalStats(
        storage,
        estimates.map((e) => ({
          bulletId: e.blockId,
          causalBeta: e.beta,
          causalPValue: e.pValue,
        })),
      );
      if (opts.applyDeprecation !== false && deprecatedIds.length > 0) {
        const deltas: PlaybookDeltaOp[] = deprecatedIds.map((bulletId) => ({
          op: "DEPRECATE",
          bulletId,
          reason: "rbc_negative_causal_effect",
        }));
        applyAndPersistPlaybookDeltas(storage, deltas, { workspaceRoot });
      }
      const db = _getMemDb(storage);
      if (db) {
        _runSql(
          db,
          `INSERT OR REPLACE INTO evo_rbc_experiments (
            experiment_id, workspace_root, winning_arm, report_json, created_at
          ) VALUES (?, ?, ?, ?, ?)`,
          [experimentId, workspaceRoot, winningArm, JSON.stringify(report), now],
        );
        _runSql(
          db,
          `INSERT OR REPLACE INTO evo_kv (key, value_json, updated_at) VALUES (?, ?, ?)`,
          [
            `rbc_active_arm:${workspaceRoot || "*"}`,
            JSON.stringify({ arm: winningArm, experimentId, updatedAt: now }),
            now,
          ],
        );
        _commit(db);
      }
    } catch {
      // fail-open
    }
  }

  return report;
}
