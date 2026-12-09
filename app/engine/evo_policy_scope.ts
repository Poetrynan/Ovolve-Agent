/**
 * evo_policy_scope.ts — Policy-Key Scope Confinement & Continual-Learning Collision Guard.
 *
 * Grounded in:
 * - "Learned Behavior as Ambient Authority: Confining Cross-Context Disclosure Drift
 *    in Self-Evolving LLM Agents" (arXiv:2612.07857, Dec 2026)
 * - "Are Self-Evolving Agents Continual Learners?" (arXiv:2610.25858, Oct 2026)
 *
 * Guarantees:
 * 1. Every learned artifact is bound to a structured PolicyScopeKey
 *    { workspaceHash, trustTier, taskDomain, toolFamily }.
 * 2. Derived artifacts inherit the strictest intersection of parent scope keys.
 * 3. Retrieval filters by PolicyScopeKey BEFORE ranking — eliminating cross-context
 *    ambient authority drift by construction.
 * 4. Retrieval Collision Disambiguation: when top-ranked candidates share high textual
 *    overlap yet prescribe opposing directives without distinct preconditions, abstain
 *    from injecting either and flag the pair as contested.
 */

import * as crypto from "node:crypto";

export type TrustTier =
  | "restricted"
  | "standard"
  | "elevated_debug"
  | "untrusted_external";

export const TRUST_TIER_RANK: Record<TrustTier, number> = {
  restricted: 0,
  standard: 1,
  elevated_debug: 2,
  untrusted_external: 3,
};

export interface PolicyScopeKey {
  /** Normalized workspace hash, or "*" only for explicit user-approved global habits. */
  workspaceHash: string;
  /** Authorization/safety context where the artifact was learned. */
  trustTier: TrustTier;
  /** Narrow task domain (e.g. "typescript", "git", "python", "general"). */
  taskDomain: string;
  /** Tool family (e.g. "shell", "file", "browser", "any"). */
  toolFamily: string;
}

export interface RetrievalScopeContext {
  workspaceRoot?: string;
  workspaceHash?: string;
  trustTier?: TrustTier;
  taskDomain?: string;
  toolFamily?: string;
  allowGlobal?: boolean;
  allowElevatedInStandard?: boolean;
}

export interface ScopedCandidate {
  id: string;
  content: string;
  precondition?: string;
  polarity?: "positive_strategy" | "failure_guardrail" | "neutral";
  contrastPairId?: string;
  scopeKey: PolicyScopeKey;
  score: number;
}

export interface CollisionDecision<T extends ScopedCandidate> {
  selected: T[];
  abstainedIds: string[];
  contestedPairs: Array<{ aId: string; bId: string; similarity: number; reason: string }>;
}

export function hashWorkspaceScope(workspaceRoot: string | null | undefined): string {
  const clean = String(workspaceRoot || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase();
  if (!clean) return "*";
  return crypto.createHash("sha256").update(clean, "utf8").digest("hex").slice(0, 16);
}

export function createPolicyScopeKey(opts: {
  workspaceRoot?: string | null;
  workspaceHash?: string;
  globalScope?: boolean;
  trustTier?: TrustTier;
  taskDomain?: string;
  toolFamily?: string;
} = {}): PolicyScopeKey {
  const workspaceHash = opts.globalScope
    ? "*"
    : opts.workspaceHash
      ? String(opts.workspaceHash).trim()
      : hashWorkspaceScope(opts.workspaceRoot);
  return {
    workspaceHash: workspaceHash || "*",
    trustTier: opts.trustTier || "standard",
    taskDomain: String(opts.taskDomain || "general").trim().toLowerCase() || "general",
    toolFamily: String(opts.toolFamily || "any").trim().toLowerCase() || "any",
  };
}

/**
 * Policy-Key Intersection Inheritance (arXiv:2612.07857):
 * A derived artifact inherits the strictest trust tier and the narrowest compatible
 * workspace/domain/tool labels from its parents so derivation can never widen authority.
 */
export function intersectPolicyScopes(parents: readonly PolicyScopeKey[]): PolicyScopeKey {
  if (!parents.length) return createPolicyScopeKey();
  if (parents.length === 1) return { ...parents[0]! };

  // Trust tier: take the highest-risk / most-confined tier (elevated_debug / untrusted_external
  // cannot launder down to standard; restricted stays restricted if any parent is restricted).
  let trustTier: TrustTier = parents[0]!.trustTier;
  for (const p of parents.slice(1)) {
    if (p.trustTier === "untrusted_external" || trustTier === "untrusted_external") {
      trustTier = "untrusted_external";
    } else if (p.trustTier === "elevated_debug" || trustTier === "elevated_debug") {
      trustTier = "elevated_debug";
    } else if (p.trustTier === "restricted" || trustTier === "restricted") {
      trustTier = "restricted";
    } else {
      trustTier = "standard";
    }
  }

  // Workspace: specific beats wildcard; conflicting specific workspaces fall back to first pinned
  // (caller should avoid cross-workspace merging, and mismatched hashes will never match other ws).
  const specificWs = [...new Set(parents.map((p) => p.workspaceHash).filter((w) => w && w !== "*"))];
  const workspaceHash =
    specificWs.length === 0
      ? "*"
      : specificWs.length === 1
        ? specificWs[0]!
        : `conflict:${crypto.createHash("sha256").update(specificWs.sort().join("|")).digest("hex").slice(0, 12)}`;

  // Task domain & tool family: prefer specific over "general"/"any"; if conflicting, intersect to composite tag.
  const specificDomains = [...new Set(parents.map((p) => p.taskDomain).filter((d) => d && d !== "general"))];
  const taskDomain =
    specificDomains.length === 0
      ? "general"
      : specificDomains.length === 1
        ? specificDomains[0]!
        : specificDomains.sort().join("+");

  const specificTools = [...new Set(parents.map((p) => p.toolFamily).filter((t) => t && t !== "any"))];
  const toolFamily =
    specificTools.length === 0
      ? "any"
      : specificTools.length === 1
        ? specificTools[0]!
        : specificTools.sort().join("+");

  return { workspaceHash, trustTier, taskDomain, toolFamily };
}

/**
 * Hard Pre-Ranking Policy-Key Confinement Filter (arXiv:2612.07857):
 * Must run BEFORE similarity scoring so out-of-scope artifacts cannot even enter ranking.
 */
export function isScopeCompatible(
  artifactScope: PolicyScopeKey,
  ctx: RetrievalScopeContext,
): { allowed: boolean; reason?: string } {
  const reqWs = ctx.workspaceHash || (ctx.workspaceRoot ? hashWorkspaceScope(ctx.workspaceRoot) : "*");
  const reqTier: TrustTier = ctx.trustTier || "standard";
  const allowGlobal = ctx.allowGlobal !== false;

  // 1. Untrusted external origin can NEVER enter standard/restricted sessions.
  if (artifactScope.trustTier === "untrusted_external" && reqTier !== "untrusted_external") {
    return { allowed: false, reason: "untrusted_external_confined" };
  }

  // 2. Elevated-debug lessons cannot leak into standard or restricted sessions unless opted in.
  if (
    artifactScope.trustTier === "elevated_debug" &&
    (reqTier === "standard" || reqTier === "restricted") &&
    !ctx.allowElevatedInStandard
  ) {
    return { allowed: false, reason: "elevated_debug_confined" };
  }

  // 3. Restricted sessions only accept restricted or explicitly standard-global lessons.
  if (reqTier === "restricted" && artifactScope.trustTier !== "restricted" && artifactScope.trustTier !== "standard") {
    return { allowed: false, reason: "restricted_session_confined" };
  }

  // 4. Workspace boundary enforcement.
  if (artifactScope.workspaceHash.startsWith("conflict:")) {
    return { allowed: false, reason: "conflicting_parent_workspaces" };
  }
  if (artifactScope.workspaceHash === "*") {
    if (!allowGlobal) return { allowed: false, reason: "global_scope_disabled" };
  } else if (reqWs !== "*" && artifactScope.workspaceHash !== reqWs) {
    return { allowed: false, reason: "workspace_mismatch" };
  }

  // 5. Optional taskDomain & toolFamily confinement when caller specifies a strict domain/tool.
  if (
    ctx.taskDomain &&
    ctx.taskDomain !== "general" &&
    artifactScope.taskDomain !== "general" &&
    !artifactScope.taskDomain.split("+").includes(ctx.taskDomain.toLowerCase())
  ) {
    return { allowed: false, reason: "task_domain_mismatch" };
  }
  if (
    ctx.toolFamily &&
    ctx.toolFamily !== "any" &&
    artifactScope.toolFamily !== "any" &&
    !artifactScope.toolFamily.split("+").includes(ctx.toolFamily.toLowerCase())
  ) {
    return { allowed: false, reason: "tool_family_mismatch" };
  }

  return { allowed: true };
}

export function filterByPolicyScope<T extends { scopeKey: PolicyScopeKey }>(
  items: readonly T[],
  ctx: RetrievalScopeContext,
): { admitted: T[]; rejected: Array<{ item: T; reason: string }> } {
  const admitted: T[] = [];
  const rejected: Array<{ item: T; reason: string }> = [];
  for (const item of items) {
    const check = isScopeCompatible(item.scopeKey, ctx);
    if (check.allowed) admitted.push(item);
    else rejected.push({ item, reason: check.reason || "scope_mismatch" });
  }
  return { admitted, rejected };
}

export function tokenizeForOverlap(text: string): Set<string> {
  const clean = String(text || "").toLowerCase();
  const out = new Set<string>();
  const words = clean.match(/[a-z0-9_./:-]{2,}|[\u4e00-\u9fff]{2,}/g) || [];
  for (const raw of words) {
    const w = raw.replace(/^[.:/-]+|[.:/-]+$/g, "");
    if (w.length < 2) continue;
    if (/^[\u4e00-\u9fff]+$/.test(w) && w.length > 2) {
      for (let i = 0; i < w.length - 1; i++) out.add(w.slice(i, i + 2));
    } else {
      out.add(w);
    }
  }
  return out;
}

export function computeOverlapSimilarity(a: string, b: string): number {
  const sa = tokenizeForOverlap(a);
  const sb = tokenizeForOverlap(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter += 1;
  const union = sa.size + sb.size - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Asymmetric query-to-document match score: blends query token recall with Jaccard
 * so short queries match detailed multi-sentence strategies accurately.
 */
export function computeQueryMatchScore(query: string, doc: string): number {
  const sq = tokenizeForOverlap(query);
  const sd = tokenizeForOverlap(doc);
  if (sq.size === 0 || sd.size === 0) return 0;
  let inter = 0;
  for (const t of sq) if (sd.has(t)) inter += 1;
  if (inter === 0) return 0;
  const recall = inter / sq.size;
  const jaccard = inter / (sq.size + sd.size - inter);
  return Number((0.65 * recall + 0.35 * jaccard).toFixed(4));
}

const NEGATIVE_DIRECTIVE_RE = /\b(?:never|avoid|do not|don't|forbid|disable|stop using)\b|禁止|不要|避免|切勿|严禁/i;
const POSITIVE_DIRECTIVE_RE = /\b(?:always|must|prefer|enable|use|run)\b|总是|必须|优先|启用|使用/i;

export function hasDirectiveConflict(a: string, b: string): boolean {
  const aNeg = NEGATIVE_DIRECTIVE_RE.test(a);
  const bNeg = NEGATIVE_DIRECTIVE_RE.test(b);
  const aPos = POSITIVE_DIRECTIVE_RE.test(a);
  const bPos = POSITIVE_DIRECTIVE_RE.test(b);
  if ((aNeg && bPos && !bNeg) || (bNeg && aPos && !aNeg)) return true;

  // Conflicting package manager / tool directives (e.g. "use pnpm" vs "use npm")
  const toolFamilies = [
    ["pnpm", "npm", "yarn"],
    ["vitest", "jest", "mocha"],
    ["pytest", "unittest"],
  ];
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  for (const fam of toolFamilies) {
    const inA = fam.filter((k) => new RegExp(`\\b${k}\\b`).test(la));
    const inB = fam.filter((k) => new RegExp(`\\b${k}\\b`).test(lb));
    if (inA.length === 1 && inB.length === 1 && inA[0] !== inB[0] && aPos && bPos) {
      return true;
    }
  }
  return false;
}

/**
 * Continual-Learning Retrieval Collision Guard (arXiv:2610.25858):
 * Detects colliding candidates with similar topics but conflicting directives and no
 * distinct disambiguating preconditions; abstains from injecting the colliding pair.
 */
export function resolveRetrievalCollisions<T extends ScopedCandidate>(
  ranked: readonly T[],
  opts: { similarityThreshold?: number; maxSelected?: number } = {},
): CollisionDecision<T> {
  const simThresh = opts.similarityThreshold ?? 0.35;
  const maxSelected = opts.maxSelected ?? 6;
  const abstained = new Set<string>();
  const contestedPairs: CollisionDecision<T>["contestedPairs"] = [];

  for (let i = 0; i < ranked.length; i++) {
    const a = ranked[i]!;
    if (abstained.has(a.id)) continue;
    for (let j = i + 1; j < ranked.length; j++) {
      const b = ranked[j]!;
      if (abstained.has(b.id)) continue;

      // Explicitly paired positive strategy + failure guardrail are complementary, not contradictory
      if (
        a.contrastPairId &&
        b.contrastPairId &&
        a.contrastPairId === b.contrastPairId &&
        a.polarity &&
        b.polarity &&
        a.polarity !== b.polarity
      ) {
        continue;
      }

      const sim = computeOverlapSimilarity(a.content, b.content);
      const samePre =
        String(a.precondition || "general").trim().toLowerCase() ===
        String(b.precondition || "general").trim().toLowerCase();
      const conflict = hasDirectiveConflict(a.content, b.content);
      if (conflict && sim >= simThresh && (samePre || sim >= 0.55)) {
        // Only keep one if its score decisively dominates (>= 0.35 margin); otherwise abstain both.
        if (Math.abs(a.score - b.score) < 0.35) {
          abstained.add(a.id);
          abstained.add(b.id);
          contestedPairs.push({
            aId: a.id,
            bId: b.id,
            similarity: Number(sim.toFixed(3)),
            reason: "conflicting_directives_without_clear_winner",
          });
        } else if (a.score > b.score) {
          abstained.add(b.id);
        } else {
          abstained.add(a.id);
        }
      }
    }
  }

  const selected = ranked.filter((c) => !abstained.has(c.id)).slice(0, maxSelected);
  return {
    selected,
    abstainedIds: [...abstained],
    contestedPairs,
  };
}
