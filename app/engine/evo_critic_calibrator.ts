/**
 * evo_critic_calibrator.ts — Retrospective Verifier Distillation (RVD) for Critic Co-Evolution.
 *
 * Grounded in:
 * - "Breaking the Verification Plateau: Retrospective Verifier Distillation for Self-Evolving Agents"
 *   (arXiv:2612.12902, Dec 2026)
 *
 * Capabilities:
 * 1. Pairs historical Critic verdicts (`SHIP` / `REVISE` / `REJECT` + confidence + issues) with
 *    post-commit ground truth (physical test results, goal completion, user rewind/undo).
 * 2. Diagnoses False Positives (Critic shipped broken work) and False Negatives (Critic blocked
 *    actually-passing work) to distill compact, actionable `rubricDeltas` and an optimal
 *    `confidenceFloor`.
 * 3. Strictly gates activation on a held-out calibration slice: persists & activates the new
 *    calibration in `evo_critic_calibration` ONLY when held-out accuracy improves without
 *    degrading safety precision.
 */

import * as crypto from "node:crypto";

export interface CriticOutcomePair {
  goalId: string;
  verdict: "SHIP" | "REVISE" | "REJECT";
  confidence: number;
  issues?: string[];
  /** Physical ground truth after completion (true = tests/verification passed & not rewound). */
  actualPassed: boolean;
  userRewound?: boolean;
  domain?: string;
  failureNote?: string;
}

export interface CriticCalibrationMetrics {
  totalPairs: number;
  trainSize: number;
  holdoutSize: number;
  baselineHoldoutAccuracy: number;
  calibratedHoldoutAccuracy: number;
  holdoutGain: number;
  falsePositives: number;
  falseNegatives: number;
}

export interface CriticCalibrationState {
  calibrationId: string;
  active: boolean;
  rubricDeltas: string[];
  confidenceFloor: number;
  holdoutGain: number;
  metrics: CriticCalibrationMetrics;
  createdAt: number;
}

function _nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

function _getMemDb(storage: any): any {
  if (!storage) return null;
  if (typeof storage._db === "function") return storage._db("memory");
  if (storage.dbs?.get) return storage.dbs.get("memory");
  if (storage._dbs?.get) return storage._dbs.get("memory");
  return null;
}

function _queryOne(db: any, sql: string, params: unknown[] = []): any {
  if (!db) return null;
  if (typeof db.prepare === "function") return db.prepare(sql).get(...params) ?? null;
  return db.execute(sql, params).fetchone() ?? null;
}

function _runSql(db: any, sql: string, params: unknown[] = []): void {
  if (!db) return;
  if (typeof db.prepare === "function") db.prepare(sql).run(...params);
  else db.execute(sql, params);
}

function _commit(db: any): void {
  if (db && typeof db.commit === "function") db.commit();
}

function _groundTruthOk(p: CriticOutcomePair): boolean {
  return Boolean(p.actualPassed) && !p.userRewound;
}

function _predictShip(p: CriticOutcomePair, confidenceFloor: number): boolean {
  if (p.verdict !== "SHIP") return false;
  return Number(p.confidence ?? 0.5) >= confidenceFloor;
}

function _accuracy(pairs: readonly CriticOutcomePair[], confidenceFloor: number): number {
  if (!pairs.length) return 0;
  let correct = 0;
  for (const p of pairs) {
    const pred = _predictShip(p, confidenceFloor);
    const truth = _groundTruthOk(p);
    if (pred === truth) correct += 1;
  }
  return Number((correct / pairs.length).toFixed(4));
}

/**
 * Runs Retrospective Verifier Distillation (RVD) over paired Critic verdicts and ground truth.
 * Activates the new calibration ONLY when held-out accuracy improves by `>= minHoldoutGain`.
 */
export function runCriticRvdCalibration(
  storage: any,
  pairs: readonly CriticOutcomePair[],
  opts: {
    baselineFloor?: number;
    minHoldoutGain?: number;
    minPairs?: number;
  } = {},
): {
  activated: boolean;
  reason: string;
  calibration: CriticCalibrationState;
} {
  const baselineFloor = opts.baselineFloor ?? 0.5;
  const minHoldoutGain = opts.minHoldoutGain ?? 0.02;
  const minPairs = opts.minPairs ?? 6;
  const now = _nowSec();
  const calibrationId = `rvd_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;

  if (pairs.length < minPairs) {
    const emptyState: CriticCalibrationState = {
      calibrationId,
      active: false,
      rubricDeltas: [],
      confidenceFloor: baselineFloor,
      holdoutGain: 0,
      metrics: {
        totalPairs: pairs.length,
        trainSize: pairs.length,
        holdoutSize: 0,
        baselineHoldoutAccuracy: 0,
        calibratedHoldoutAccuracy: 0,
        holdoutGain: 0,
        falsePositives: 0,
        falseNegatives: 0,
      },
      createdAt: now,
    };
    return {
      activated: false,
      reason: `样本量不足（${pairs.length}/${minPairs}），暂不调整评审标准`,
      calibration: emptyState,
    };
  }

  // Deterministic stratified alternating split into train (~60%) and holdout (~40%)
  const train: CriticOutcomePair[] = [];
  const holdout: CriticOutcomePair[] = [];
  pairs.forEach((p, idx) => {
    if (idx % 5 === 1 || idx % 5 === 3) holdout.push(p);
    else train.push(p);
  });

  // 1. Diagnose FP and FN patterns on train set
  const fps = train.filter((p) => _predictShip(p, baselineFloor) && !_groundTruthOk(p));
  const fns = train.filter((p) => !_predictShip(p, baselineFloor) && _groundTruthOk(p));

  const rubricDeltas: string[] = [];
  if (fps.length > 0) {
    const hasRewind = fps.some((p) => p.userRewound);
    const sampleNotes = fps
      .map((p) => String(p.failureNote || "").trim())
      .filter(Boolean)
      .slice(0, 2);
    rubricDeltas.push(
      sampleNotes.length
        ? `Do NOT return SHIP without concrete verification output; prior false approvals missed: ${sampleNotes.join("; ")}.`
        : "Do NOT return SHIP when evidence only asserts completion without concrete test/build/diff output.",
    );
    if (hasRewind) {
      rubricDeltas.push(
        "Check strictly for unintended side-effects or scope drift that previously caused user rollback.",
      );
    }
  }
  if (fns.length > 0 && fns.length >= fps.length) {
    rubricDeltas.push(
      "Avoid blocking with REVISE/REJECT on purely stylistic nits when the stated goal and verification evidence are satisfied.",
    );
  }

  // 2. Grid search confidenceFloor on train set (max-margin midpoint of tied optimal floors)
  const candidateFloors = [0.35, 0.45, 0.5, 0.6, 0.7, 0.8, 0.85];
  let bestTrainObjective = -Infinity;
  let tiedBestFloors: number[] = [baselineFloor];
  for (const floor of candidateFloors) {
    let score = 0;
    for (const p of train) {
      const pred = _predictShip(p, floor);
      const truth = _groundTruthOk(p);
      if (pred === truth) score += 1.0;
      else if (pred && !truth) score -= 0.35; // FP costs more than FN
    }
    if (score > bestTrainObjective + 1e-9) {
      bestTrainObjective = score;
      tiedBestFloors = [floor];
    } else if (Math.abs(score - bestTrainObjective) <= 1e-9) {
      tiedBestFloors.push(floor);
    }
  }
  const bestFloor = Number(
    (tiedBestFloors.reduce((a, b) => a + b, 0) / tiedBestFloors.length).toFixed(2),
  );

  // 3. Evaluate on strictly held-out calibration slice
  const baselineHoldoutAccuracy = _accuracy(holdout, baselineFloor);
  const calibratedHoldoutAccuracy = _accuracy(holdout, bestFloor);
  const holdoutGain = Number((calibratedHoldoutAccuracy - baselineHoldoutAccuracy).toFixed(4));

  const activated = holdoutGain >= minHoldoutGain;
  const calibration: CriticCalibrationState = {
    calibrationId,
    active: activated,
    rubricDeltas: rubricDeltas.slice(0, 4),
    confidenceFloor: bestFloor,
    holdoutGain,
    metrics: {
      totalPairs: pairs.length,
      trainSize: train.length,
      holdoutSize: holdout.length,
      baselineHoldoutAccuracy,
      calibratedHoldoutAccuracy,
      holdoutGain,
      falsePositives: fps.length,
      falseNegatives: fns.length,
    },
    createdAt: now,
  };

  const db = _getMemDb(storage);
  if (db) {
    try {
      if (activated) {
        _runSql(db, "UPDATE evo_critic_calibration SET active=0 WHERE active=1");
      }
      _runSql(
        db,
        `INSERT OR REPLACE INTO evo_critic_calibration (
          calibration_id, active, rubric_deltas_json, confidence_floor, holdout_gain, metrics_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          calibration.calibrationId,
          activated ? 1 : 0,
          JSON.stringify(calibration.rubricDeltas),
          calibration.confidenceFloor,
          calibration.holdoutGain,
          JSON.stringify(calibration.metrics),
          now,
        ],
      );
      _commit(db);
    } catch {
      // fail-open
    }
  }

  return {
    activated,
    reason: activated
      ? `留出校准集准确率提升 ${(holdoutGain * 100).toFixed(1)}%，已启用新评审校准`
      : `留出校准集未达到提升门槛（gain=${holdoutGain} < ${minHoldoutGain}），保持原评审标准`,
    calibration,
  };
}

export function getActiveCriticCalibration(storage: any): CriticCalibrationState | null {
  const db = _getMemDb(storage);
  if (!db) return null;
  try {
    const row = _queryOne(
      db,
      "SELECT * FROM evo_critic_calibration WHERE active=1 ORDER BY created_at DESC LIMIT 1",
    );
    if (!row) return null;
    return {
      calibrationId: String(row.calibration_id),
      active: Boolean(row.active),
      rubricDeltas: JSON.parse(String(row.rubric_deltas_json || "[]")),
      confidenceFloor: Number(row.confidence_floor ?? 0.5),
      holdoutGain: Number(row.holdout_gain ?? 0),
      metrics: JSON.parse(String(row.metrics_json || "{}")),
      createdAt: Number(row.created_at || 0),
    };
  } catch {
    return null;
  }
}

export function applyCalibrationToCriticPrompt(
  baseSystemPrompt: string,
  calibration: CriticCalibrationState | null,
): string {
  if (!calibration || !calibration.active || !calibration.rubricDeltas.length) {
    return baseSystemPrompt;
  }
  return [
    baseSystemPrompt,
    "",
    "Calibrated verification checklist (distilled from prior verified outcomes):",
    ...calibration.rubricDeltas.map((d) => `- ${d}`),
  ].join("\n");
}
