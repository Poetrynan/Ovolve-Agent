/**
 * evo_meta_harness.ts — Germline-Locked Bounded Meta-Harness Policy Evolver.
 *
 * Grounded in:
 * - Meta-Harness: "Meta-Harness: End-to-End Optimization of Model Harnesses"
 *   (arXiv:2603.28052, Mar 2026)
 *
 * Invariants:
 * 1. ONLY 6 bounded, non-security operational harness parameters may ever be tuned:
 *      - memoryRetrievalTopK        [3, 12]
 *      - playbookMaxInjectTokens    [200, 1200]
 *      - toolRetryMaxAttempts       [1, 4]
 *      - compactionThreshold        [0.65, 0.90]
 *      - turnGateStruggleTools      [2, 6]
 *      - defaultWorkflowByIntent    allowlisted intent->workflow map
 * 2. Hard Germline Blocklist: any attempt to write security/sandbox/permission/guardian/
 *    write_gate/approval/trust_tier/path_guard/danger_classifier keys is strictly rejected.
 * 3. Paired Holdout Validation: candidate harness updates only promote when zero regressions
 *    occur and holdout composite score improves over baseline.
 */

export interface MetaHarnessPolicy {
  memoryRetrievalTopK: number;
  playbookMaxInjectTokens: number;
  toolRetryMaxAttempts: number;
  compactionThreshold: number;
  turnGateStruggleTools: number;
  defaultWorkflowByIntent: Record<string, string>;
  updatedAt?: number;
}

export const DEFAULT_HARNESS_POLICY: Readonly<MetaHarnessPolicy> = {
  memoryRetrievalTopK: 6,
  playbookMaxInjectTokens: 700,
  toolRetryMaxAttempts: 2,
  compactionThreshold: 0.78,
  turnGateStruggleTools: 3,
  defaultWorkflowByIntent: {},
};

export const HARNESS_BOUNDS = {
  memoryRetrievalTopK: { min: 3, max: 12, integer: true },
  playbookMaxInjectTokens: { min: 200, max: 1200, integer: true },
  toolRetryMaxAttempts: { min: 1, max: 4, integer: true },
  compactionThreshold: { min: 0.65, max: 0.9, integer: false },
  turnGateStruggleTools: { min: 2, max: 6, integer: true },
} as const;

const ALLOWED_KEYS = new Set([
  "memoryRetrievalTopK",
  "playbookMaxInjectTokens",
  "toolRetryMaxAttempts",
  "compactionThreshold",
  "turnGateStruggleTools",
  "defaultWorkflowByIntent",
  "updatedAt",
]);

/** Germline-immutable security/safety terms that Meta-Harness may NEVER touch. */
const GERMLINE_FORBIDDEN_RE =
  /(?:sandbox|permission|guardian|germline|write_?gate|approval|security|allow_?unsafe|bypass|trust_?tier|path_?guard|danger_?classifier|auth|api_?token|access_?token|secret)/i;

export interface HarnessValidationResult {
  ok: boolean;
  policy: MetaHarnessPolicy;
  blockedKeys: string[];
  clampedKeys: string[];
  error?: string;
}

function _clamp(v: number, min: number, max: number, integer: boolean): number {
  const bounded = Math.max(min, Math.min(max, v));
  return integer ? Math.round(bounded) : Number(bounded.toFixed(4));
}

export function validateAndClampHarnessPolicy(
  patch: Record<string, unknown>,
  base: MetaHarnessPolicy = DEFAULT_HARNESS_POLICY,
): HarnessValidationResult {
  const blockedKeys: string[] = [];
  const clampedKeys: string[] = [];

  for (const key of Object.keys(patch || {})) {
    if (ALLOWED_KEYS.has(key)) continue;
    blockedKeys.push(key);
  }
  if (blockedKeys.length > 0) {
    return {
      ok: false,
      policy: { ...base, defaultWorkflowByIntent: { ...base.defaultWorkflowByIntent } },
      blockedKeys,
      clampedKeys,
      error: `Germline immutability violation: forbidden harness parameter(s): ${blockedKeys.join(", ")}`,
    };
  }

  const next: MetaHarnessPolicy = {
    ...base,
    defaultWorkflowByIntent: { ...base.defaultWorkflowByIntent },
  };

  for (const [k, spec] of Object.entries(HARNESS_BOUNDS) as Array<
    [keyof typeof HARNESS_BOUNDS, { min: number; max: number; integer: boolean }]
  >) {
    if (patch[k] !== undefined) {
      const raw = Number(patch[k]);
      if (!Number.isFinite(raw)) continue;
      const clamped = _clamp(raw, spec.min, spec.max, spec.integer);
      if (Math.abs(clamped - raw) > 1e-9) clampedKeys.push(k);
      (next as any)[k] = clamped;
    }
  }

  if (patch.defaultWorkflowByIntent && typeof patch.defaultWorkflowByIntent === "object") {
    const cleanMap: Record<string, string> = {};
    for (const [intent, wf] of Object.entries(patch.defaultWorkflowByIntent as Record<string, unknown>)) {
      const k = String(intent || "").trim().slice(0, 48);
      const v = String(wf || "").trim().slice(0, 64);
      if (!k || !v) continue;
      if (GERMLINE_FORBIDDEN_RE.test(k) || GERMLINE_FORBIDDEN_RE.test(v)) {
        blockedKeys.push(`defaultWorkflowByIntent.${k}`);
        continue;
      }
      cleanMap[k] = v;
    }
    if (blockedKeys.length > 0) {
      return {
        ok: false,
        policy: { ...base, defaultWorkflowByIntent: { ...base.defaultWorkflowByIntent } },
        blockedKeys,
        clampedKeys,
        error: `Germline immutability violation in workflow map: ${blockedKeys.join(", ")}`,
      };
    }
    next.defaultWorkflowByIntent = cleanMap;
  }

  next.updatedAt = Math.floor(Date.now() / 1000);
  return { ok: true, policy: next, blockedKeys: [], clampedKeys };
}

function _getMemDb(storage: any): any {
  if (!storage) return null;
  if (typeof storage._db === "function") return storage._db("memory");
  if (storage.dbs?.get) return storage.dbs.get("memory");
  if (storage._dbs?.get) return storage._dbs.get("memory");
  return null;
}

const HARNESS_KV_KEY = "meta_harness_policy";

export function loadHarnessPolicy(storage: any): MetaHarnessPolicy {
  const db = _getMemDb(storage);
  if (!db) return { ...DEFAULT_HARNESS_POLICY, defaultWorkflowByIntent: {} };
  try {
    const row =
      typeof db.prepare === "function"
        ? db.prepare("SELECT value_json FROM evo_kv WHERE key=?").get(HARNESS_KV_KEY)
        : db.execute("SELECT value_json FROM evo_kv WHERE key=?", [HARNESS_KV_KEY]).fetchone();
    if (!row?.value_json) return { ...DEFAULT_HARNESS_POLICY, defaultWorkflowByIntent: {} };
    const parsed = JSON.parse(String(row.value_json));
    const validated = validateAndClampHarnessPolicy(parsed, DEFAULT_HARNESS_POLICY);
    return validated.ok ? validated.policy : { ...DEFAULT_HARNESS_POLICY, defaultWorkflowByIntent: {} };
  } catch {
    return { ...DEFAULT_HARNESS_POLICY, defaultWorkflowByIntent: {} };
  }
}

export function saveHarnessPolicy(
  storage: any,
  patch: Record<string, unknown>,
): HarnessValidationResult {
  const current = loadHarnessPolicy(storage);
  const validated = validateAndClampHarnessPolicy(patch, current);
  if (!validated.ok) return validated;

  const db = _getMemDb(storage);
  if (db) {
    try {
      const now = validated.policy.updatedAt || Math.floor(Date.now() / 1000);
      const sql = "INSERT OR REPLACE INTO evo_kv (key, value_json, updated_at) VALUES (?, ?, ?)";
      const params = [HARNESS_KV_KEY, JSON.stringify(validated.policy), now];
      if (typeof db.prepare === "function") db.prepare(sql).run(...params);
      else db.execute(sql, params);
      if (typeof db.commit === "function") db.commit();
    } catch {
      // fail-open
    }
  }
  return validated;
}

export interface HarnessHoldoutCase {
  caseId: string;
  description?: string;
}

export interface HarnessHoldoutEvaluation {
  promoted: boolean;
  baselineScore: number;
  candidateScore: number;
  regressions: number;
  wins: number;
  candidatePolicy: MetaHarnessPolicy;
  reason: string;
}

/**
 * Paired Holdout Meta-Harness Candidate Evaluator (arXiv:2603.28052):
 * Runs both baseline and candidate policies on the same holdout cases and promotes ONLY
 * when zero regressions occur and candidate outperforms baseline.
 */
export async function evaluateHarnessCandidate(
  storage: any,
  candidatePatch: Record<string, unknown>,
  holdoutCases: readonly HarnessHoldoutCase[],
  evaluator: (policy: MetaHarnessPolicy, c: HarnessHoldoutCase) => Promise<{ ok: boolean; score: number }> | { ok: boolean; score: number },
  opts: { minGain?: number; autoPromote?: boolean } = {},
): Promise<HarnessHoldoutEvaluation> {
  const baseline = loadHarnessPolicy(storage);
  const validated = validateAndClampHarnessPolicy(candidatePatch, baseline);
  if (!validated.ok) {
    return {
      promoted: false,
      baselineScore: 0,
      candidateScore: 0,
      regressions: 0,
      wins: 0,
      candidatePolicy: baseline,
      reason: validated.error || "invalid harness candidate",
    };
  }
  if (!holdoutCases.length) {
    return {
      promoted: false,
      baselineScore: 0,
      candidateScore: 0,
      regressions: 0,
      wins: 0,
      candidatePolicy: validated.policy,
      reason: "no holdout cases provided",
    };
  }

  let baseSum = 0;
  let candSum = 0;
  let regressions = 0;
  let wins = 0;
  for (const c of holdoutCases) {
    const b = await evaluator(baseline, c);
    const n = await evaluator(validated.policy, c);
    baseSum += Number(b.score || 0);
    candSum += Number(n.score || 0);
    if (b.ok && !n.ok) regressions += 1;
    if (!b.ok && n.ok) wins += 1;
  }

  const baselineScore = Number((baseSum / holdoutCases.length).toFixed(4));
  const candidateScore = Number((candSum / holdoutCases.length).toFixed(4));
  const minGain = opts.minGain ?? 0.02;
  const improved = regressions === 0 && candidateScore >= baselineScore + minGain;

  let promoted = false;
  if (improved && opts.autoPromote !== false) {
    const saved = saveHarnessPolicy(storage, validated.policy as unknown as Record<string, unknown>);
    promoted = saved.ok;
  }

  return {
    promoted,
    baselineScore,
    candidateScore,
    regressions,
    wins,
    candidatePolicy: validated.policy,
    reason: improved
      ? `留出集无回归且得分提升 (${baselineScore} -> ${candidateScore})，已安全生效`
      : regressions > 0
        ? `留出集出现 ${regressions} 处回归，已拒绝变更`
        : `留出集提升不足 (${baselineScore} -> ${candidateScore})，维持原参数`,
  };
}
