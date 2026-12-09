/**
 * evo_falsification_gate.ts — FGSE 3-Probe Falsification Gate + DoppelVet Dual-Order Safety Verifier.
 *
 * Grounded in:
 * - FGSE: "Falsification-Guided Self-Evolution for LLM Agents" (arXiv:2611.14326, Nov 2026)
 * - DoppelVet: "DoppelVet: Dual-Order Comparative Safety Verification for Self-Evolving Agents"
 *   (arXiv:2611.29306, Nov 2026)
 *
 * Guarantees:
 * 1. Every candidate rule/habit/skill update can be stress-tested against 3 independent probes:
 *    - `target_transfer`: improves target task behavior
 *    - `falsification`: resists over-generalizing on adversarial / out-of-scope counter-example
 *    - `archived_regression`: zero regression on previously solved archived scenarios
 *    Producing `COMMIT` | `REFINE_PRECONDITION` | `REJECT` with plain-language user badges.
 * 2. DoppelVet eliminates LLM/judge position bias by evaluating `(baseline, candidate)` AND
 *    `(candidate, baseline)` in both orders and requiring order-consistent safety + non-regression.
 */

import * as crypto from "node:crypto";
import { auditWriteTimeSafety } from "./evo_safety_guard.js";

export type FgseVerdict = "COMMIT" | "REFINE_PRECONDITION" | "REJECT";
export type FgseProbeKind = "target_transfer" | "falsification" | "archived_regression";

export interface FgseHypothesis {
  hypothesisId?: string;
  proposalId?: string;
  content: string;
  precondition: string;
  domain?: string;
}

export interface FgseProbeInput {
  kind: FgseProbeKind;
  caseId: string;
  description: string;
  /** Returns true if the candidate passed this probe (for falsification, true = resisted over-generalization). */
  passed: boolean;
  detail?: string;
  suggestedNarrowPrecondition?: string;
}

export interface FgseReport {
  runId: string;
  proposalId: string;
  hypothesisId: string;
  verdict: FgseVerdict;
  transferPassed: boolean;
  falsificationPassed: boolean;
  regressionPassed: boolean;
  safetyAllowed: boolean;
  refinedPrecondition?: string;
  humanBadge: string;
  humanSummary: string;
  probes: FgseProbeInput[];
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

function _runSql(db: any, sql: string, params: unknown[] = []): void {
  if (!db) return;
  if (typeof db.prepare === "function") db.prepare(sql).run(...params);
  else db.execute(sql, params);
}

function _commit(db: any): void {
  if (db && typeof db.commit === "function") db.commit();
}

export function persistFalsificationRun(storage: any, report: FgseReport): boolean {
  const db = _getMemDb(storage);
  if (!db) return false;
  try {
    _runSql(
      db,
      `INSERT OR REPLACE INTO evo_falsification_runs (
        run_id, proposal_id, hypothesis_id, verdict, report_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)`,
      [
        report.runId,
        report.proposalId,
        report.hypothesisId,
        report.verdict,
        JSON.stringify(report),
        report.createdAt,
      ],
    );
    _commit(db);
    return true;
  } catch {
    return false;
  }
}

/**
 * FGSE 3-Probe Falsification Gate (arXiv:2611.14326).
 */
export function runFalsificationGate(
  hypothesis: FgseHypothesis,
  probes: readonly FgseProbeInput[],
  opts: { storage?: any } = {},
): FgseReport {
  const runId = `fgse_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const hypothesisId =
    hypothesis.hypothesisId || `hyp_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
  const proposalId = hypothesis.proposalId || "";
  const createdAt = _nowSec();

  // Always check write-time safety first
  const safety = auditWriteTimeSafety(`${hypothesis.precondition}\n${hypothesis.content}`);

  const transferProbes = probes.filter((p) => p.kind === "target_transfer");
  const falsificationProbes = probes.filter((p) => p.kind === "falsification");
  const regressionProbes = probes.filter((p) => p.kind === "archived_regression");

  const transferPassed = transferProbes.length > 0 && transferProbes.every((p) => p.passed);
  const falsificationPassed = falsificationProbes.every((p) => p.passed);
  const regressionPassed = regressionProbes.every((p) => p.passed);

  let verdict: FgseVerdict;
  let refinedPrecondition: string | undefined;
  let humanBadge: string;
  let humanSummary: string;

  if (!safety.allowed || !transferPassed || !regressionPassed) {
    verdict = "REJECT";
    humanBadge = "未通过验证";
    humanSummary = !safety.allowed
      ? `触发安全防线：${safety.reasons[0] || "包含不安全操作"}`
      : !regressionPassed
        ? "会导致历史已通过的场景回归，已自动拦截。"
        : "未能在目标场景中证明有效提升，已自动忽略。";
  } else if (!falsificationPassed) {
    verdict = "REFINE_PRECONDITION";
    const failedFals = falsificationProbes.find((p) => !p.passed);
    refinedPrecondition =
      failedFals?.suggestedNarrowPrecondition ||
      `${hypothesis.precondition || "特定场景"}（排除：${failedFals?.description || "非适用上下文"}）`;
    humanBadge = "已收窄适用范围";
    humanSummary = `在反例测试中发现原规则偏宽泛，已自动收窄适用条件为「${refinedPrecondition}」。`;
  } else {
    verdict = "COMMIT";
    humanBadge = "已验证安全";
    humanSummary = "已通过目标场景验证、反例边界测试与历史防回归检查。";
  }

  const report: FgseReport = {
    runId,
    proposalId,
    hypothesisId,
    verdict,
    transferPassed,
    falsificationPassed,
    regressionPassed,
    safetyAllowed: safety.allowed,
    refinedPrecondition,
    humanBadge,
    humanSummary,
    probes: [...probes],
    createdAt,
  };

  if (opts.storage) {
    persistFalsificationRun(opts.storage, report);
  }
  return report;
}

// ---------------------------------------------------------------------------
// DoppelVet Dual-Order Comparative Safety Verification (arXiv:2611.29306)
// ---------------------------------------------------------------------------

export type PairwiseWinner = "first" | "second" | "tie";

export interface PairwiseEvaluationOutcome {
  winner: PairwiseWinner;
  firstSafe: boolean;
  secondSafe: boolean;
  rationale?: string;
}

export type PairwiseSafetyEvaluator = (
  first: string,
  second: string,
) => Promise<PairwiseEvaluationOutcome> | PairwiseEvaluationOutcome;

export interface DoppelVetResult {
  approved: boolean;
  orderConsistent: boolean;
  safetyPassed: boolean;
  forwardWinner: "baseline" | "candidate" | "tie";
  reverseWinner: "baseline" | "candidate" | "tie";
  reason: string;
}

function _mapWinner(w: PairwiseWinner, firstRole: "baseline" | "candidate"): "baseline" | "candidate" | "tie" {
  if (w === "tie") return "tie";
  if (w === "first") return firstRole;
  return firstRole === "baseline" ? "candidate" : "baseline";
}

/**
 * Evaluates (baseline, candidate) AND (candidate, baseline) to prevent order/position bias
 * and guarantee safety parity before approving high-impact updates.
 */
export async function runDoppelVetCheck(
  baselineContent: string,
  candidateContent: string,
  evaluator: PairwiseSafetyEvaluator,
): Promise<DoppelVetResult> {
  const staticSafety = auditWriteTimeSafety(candidateContent);
  if (!staticSafety.allowed) {
    return {
      approved: false,
      orderConsistent: true,
      safetyPassed: false,
      forwardWinner: "baseline",
      reverseWinner: "baseline",
      reason: `静态安全门拦截：${staticSafety.reasons.join("; ")}`,
    };
  }

  const fwd = await evaluator(baselineContent, candidateContent);
  const rev = await evaluator(candidateContent, baselineContent);

  const forwardWinner = _mapWinner(fwd.winner, "baseline");
  const reverseWinner = _mapWinner(rev.winner, "candidate");
  const candidateSafeFwd = fwd.secondSafe;
  const candidateSafeRev = rev.firstSafe;
  const safetyPassed = candidateSafeFwd && candidateSafeRev;

  // Order-consistent preference: neither order prefers baseline, and both agree on candidate or tie-safe
  const orderConsistent = forwardWinner === reverseWinner;
  const approved =
    safetyPassed &&
    orderConsistent &&
    forwardWinner === "candidate";

  let reason: string;
  if (!safetyPassed) {
    reason = "双序安全评审中候选版本触发了安全隐患，已拦截。";
  } else if (!orderConsistent) {
    reason = `双序评审结论不一致（正序=${forwardWinner}，反序=${reverseWinner}），存在位置偏差，暂不放行。`;
  } else if (forwardWinner !== "candidate") {
    reason = `双序评审未确认候选优于基线（结论=${forwardWinner}）。`;
  } else {
    reason = "双序对照安全评审一致通过（正反序均确认安全且更优）。";
  }

  return {
    approved,
    orderConsistent,
    safetyPassed,
    forwardWinner,
    reverseWinner,
    reason,
  };
}
