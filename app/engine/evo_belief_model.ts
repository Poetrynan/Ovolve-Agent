/**
 * evo_belief_model.ts — BEAM + EBM Bayesian 5-State Belief Engine & SOMem Versioned Edit Log.
 *
 * Grounded in:
 * - BEAM: "Memory as Belief: Bayesian Evolution of Memory for Self-Evolving LLM Agents"
 *   (arXiv:2610.25119, Oct 2026)
 * - EBM: "Evolving Belief Memory for Continual Learning Agents" (arXiv:2612.06712, Dec 2026)
 * - SOMem: "Guarding Memory Validity: Learning Joint Schema and Content Maintenance"
 *   (arXiv:2612.12580, Dec 2026)
 *
 * Replaces raw integer helpful/harmful counters with:
 * 1. Context-conditioned Beta-Binomial posterior Beta(alpha, beta) per task domain.
 * 2. Conservative Lower Confidence Bound (LCB) & Upper Confidence Bound (UCB) so
 *    1 lucky win never outranks a 9/10 battle-tested habit.
 * 3. Explicit 5-state belief lifecycle:
 *      hypothesis -> supported -> verified | contested | refuted
 *    Unresolved hypotheses survive safely across task boundaries until empirical evidence decides.
 * 4. Reversible versioned edit delta log (SOMem) for traceable rollback of flawed edits.
 */

export type BeliefState =
  | "hypothesis"
  | "supported"
  | "verified"
  | "contested"
  | "refuted";

export interface DomainPosterior {
  alpha: number;
  beta: number;
  observations: number;
  lastUpdatedAt: number;
}

export interface BeliefModel {
  /** Global Beta prior/posterior across domains (default weak prior Beta(1.5, 1.5)). */
  alpha: number;
  beta: number;
  /** Context-conditioned domain posteriors (e.g., "typescript", "git", "general"). */
  byDomain: Record<string, DomainPosterior>;
  state: BeliefState;
  contestedWith: string[];
  lastEvidenceAt: number;
}

export interface VersionDeltaEntry {
  version: number;
  at: number;
  reason: string;
  previousContent: string;
  previousPrecondition?: string;
}

export function createInitialBelief(opts: {
  initialState?: BeliefState;
  priorAlpha?: number;
  priorBeta?: number;
  now?: number;
} = {}): BeliefModel {
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const model: BeliefModel = {
    alpha: opts.priorAlpha ?? 1.5,
    beta: opts.priorBeta ?? 1.5,
    byDomain: {},
    state: opts.initialState ?? "hypothesis",
    contestedWith: [],
    lastEvidenceAt: now,
  };
  if (!opts.initialState) {
    model.state = deriveBeliefState(model);
  }
  return model;
}

/**
 * Beta posterior mean, variance, conservative LCB (mean - z*sd), and optimistic UCB (mean + z*sd).
 */
export function computeBeliefStats(
  alpha: number,
  beta: number,
  z = 1.28,
): { mean: number; stdDev: number; lcb: number; ucb: number; effectiveN: number } {
  const a = Math.max(0.1, Number(alpha) || 1.5);
  const b = Math.max(0.1, Number(beta) || 1.5);
  const sum = a + b;
  const mean = a / sum;
  const variance = (a * b) / (sum * sum * (sum + 1));
  const stdDev = Math.sqrt(Math.max(0, variance));
  const lcb = Math.max(0, Math.min(1, mean - z * stdDev));
  const ucb = Math.max(0, Math.min(1, mean + z * stdDev));
  // Subtract default weak prior mass (3.0) to estimate empirical observations
  const effectiveN = Math.max(0, sum - 3.0);
  return {
    mean: Number(mean.toFixed(4)),
    stdDev: Number(stdDev.toFixed(4)),
    lcb: Number(lcb.toFixed(4)),
    ucb: Number(ucb.toFixed(4)),
    effectiveN: Number(effectiveN.toFixed(2)),
  };
}

/**
 * Context-conditioned valuation (BEAM): blends domain-specific posterior with global posterior
 * weighted by domain observation count.
 */
export function evaluateBeliefInDomain(
  belief: BeliefModel,
  taskDomain = "general",
): { mean: number; lcb: number; ucb: number; effectiveN: number; state: BeliefState } {
  const domKey = String(taskDomain || "general").trim().toLowerCase() || "general";
  const dom = belief.byDomain?.[domKey];
  if (dom && dom.observations >= 1) {
    // Shrinkage blend: domain evidence + mild global prior
    const blendedAlpha = dom.alpha + 0.35 * belief.alpha;
    const blendedBeta = dom.beta + 0.35 * belief.beta;
    const stats = computeBeliefStats(blendedAlpha, blendedBeta);
    return { ...stats, state: belief.state };
  }
  const stats = computeBeliefStats(belief.alpha, belief.beta);
  return { ...stats, state: belief.state };
}

export function deriveBeliefState(belief: BeliefModel): BeliefState {
  if (belief.contestedWith && belief.contestedWith.length > 0) {
    return "contested";
  }
  const stats = computeBeliefStats(belief.alpha, belief.beta);
  // Refuted: strong evidence that this habit harms performance (UCB < 0.42 with >= 2.5 obs)
  if (stats.effectiveN >= 2.5 && stats.ucb < 0.42) {
    return "refuted";
  }
  // Verified: conservative LCB >= 0.60 with >= 4 empirical observations
  if (stats.effectiveN >= 4 && stats.lcb >= 0.6) {
    return "verified";
  }
  // Supported: positive posterior mean >= 0.58 with >= 1.5 observations
  if (stats.effectiveN >= 1.5 && stats.mean >= 0.58) {
    return "supported";
  }
  return "hypothesis";
}

/**
 * Online Bayesian belief update from execution feedback (success / failure / neutral).
 * Weight allows stronger updates from verified physical tests (e.g. weight=1.5) vs weak signals (0.5).
 */
export function updateBeliefWithEvidence(
  belief: BeliefModel,
  evidence: {
    outcome: "helpful" | "harmful" | "neutral";
    taskDomain?: string;
    weight?: number;
    now?: number;
  },
): BeliefModel {
  const now = evidence.now ?? Math.floor(Date.now() / 1000);
  const w = Math.max(0.1, Math.min(3.0, Number(evidence.weight ?? 1.0)));
  const domKey = String(evidence.taskDomain || "general").trim().toLowerCase() || "general";

  const next: BeliefModel = {
    alpha: belief.alpha,
    beta: belief.beta,
    byDomain: { ...(belief.byDomain || {}) },
    state: belief.state,
    contestedWith: [...(belief.contestedWith || [])],
    lastEvidenceAt: now,
  };

  const prevDom = next.byDomain[domKey] || {
    alpha: 1.0,
    beta: 1.0,
    observations: 0,
    lastUpdatedAt: now,
  };
  const nextDom: DomainPosterior = { ...prevDom, lastUpdatedAt: now };

  if (evidence.outcome === "helpful") {
    next.alpha = Number((next.alpha + w).toFixed(4));
    nextDom.alpha = Number((nextDom.alpha + w).toFixed(4));
    nextDom.observations += 1;
  } else if (evidence.outcome === "harmful") {
    next.beta = Number((next.beta + w).toFixed(4));
    nextDom.beta = Number((nextDom.beta + w).toFixed(4));
    nextDom.observations += 1;
  } else {
    // Neutral nudges gently toward uncertainty (slight symmetric mass)
    next.alpha = Number((next.alpha + 0.1 * w).toFixed(4));
    next.beta = Number((next.beta + 0.1 * w).toFixed(4));
    nextDom.observations += 1;
  }

  next.byDomain[domKey] = nextDom;
  next.state = deriveBeliefState(next);
  return next;
}

/**
 * Mild temporal forgetting toward the weak prior so stale beliefs smoothly lose certainty
 * if unverified for many weeks (EBM revisability).
 */
export function decayBeliefTowardPrior(
  belief: BeliefModel,
  ageDays: number,
  halfLifeDays = 60,
): BeliefModel {
  if (ageDays <= 0 || halfLifeDays <= 0) return belief;
  const retain = Math.pow(0.5, ageDays / halfLifeDays);
  const priorA = 1.5;
  const priorB = 1.5;
  const next: BeliefModel = {
    ...belief,
    alpha: Number((priorA + (belief.alpha - priorA) * retain).toFixed(4)),
    beta: Number((priorB + (belief.beta - priorB) * retain).toFixed(4)),
    byDomain: { ...(belief.byDomain || {}) },
    contestedWith: [...(belief.contestedWith || [])],
  };
  next.state = deriveBeliefState(next);
  return next;
}

/** SOMem reversible edit log helper: appends a capped snapshot before modifying content. */
export function appendVersionDelta(
  log: readonly VersionDeltaEntry[],
  previousContent: string,
  reason: string,
  previousPrecondition?: string,
  cap = 10,
): VersionDeltaEntry[] {
  const nextVersion = (log.length ? log[log.length - 1]!.version : 0) + 1;
  const entry: VersionDeltaEntry = {
    version: nextVersion,
    at: Math.floor(Date.now() / 1000),
    reason,
    previousContent,
    previousPrecondition,
  };
  return [...log, entry].slice(-cap);
}

/** Revert content to the most recent version delta if available. */
export function revertLastVersionDelta(log: readonly VersionDeltaEntry[]): {
  reverted: boolean;
  content?: string;
  precondition?: string;
  remainingLog: VersionDeltaEntry[];
} {
  if (!log.length) return { reverted: false, remainingLog: [] };
  const last = log[log.length - 1]!;
  return {
    reverted: true,
    content: last.previousContent,
    precondition: last.previousPrecondition,
    remainingLog: log.slice(0, -1),
  };
}
