/**
 * evo_playbook.ts — ACE Atomic Delta Playbook + A-MEM Links + Policy-Key & BEAM Scoped Retrieval.
 *
 * Grounded in:
 * - ACE: "Agentic Context Engineering: Evolving Contexts for Self-Improving Language Models"
 *   (arXiv:2510.04618, Oct 2025)
 * - A-MEM: "Agentic Memory for LLM Agents" (arXiv:2502.12110, Feb 2025)
 * - Policy-Key Confinement (arXiv:2612.07857) & Continual-Learning Collision Guard (arXiv:2610.25858)
 * - BEAM / EBM Bayesian Beliefs (arXiv:2610.25119, arXiv:2612.06712) & SOMem Reversible Edits (arXiv:2612.12580)
 *
 * Key guarantees:
 * 1. Atomic delta mutations (`ADD`, `INCREMENT_HELPFUL`, `INCREMENT_HARMFUL`, `REFINE`, `DEPRECATE`,
 *    `MERGE`, `REVERT`) prevent context collapse — never rewrites the full playbook wholesale.
 * 2. Every write passes `auditWriteTimeSafety` (SAVER + EVOMAL + memory_guard).
 * 3. Every retrieval runs `filterByPolicyScope` BEFORE similarity/LCB ranking, followed by
 *    `resolveRetrievalCollisions` abstention and RBC empty-arm fallback respect.
 * 4. Prompt-cache-safe `<system-reminder>` rendering for user-side turns + controlled marker block
 *    (`<!-- ovolve:playbook:start -->` ... `<!-- ovolve:playbook:end -->`) for `AGENTS.md`.
 */

import * as crypto from "node:crypto";
import {
  type PolicyScopeKey,
  type RetrievalScopeContext,
  type TrustTier,
  computeOverlapSimilarity,
  computeQueryMatchScore,
  createPolicyScopeKey,
  filterByPolicyScope,
  intersectPolicyScopes,
  resolveRetrievalCollisions,
} from "./evo_policy_scope.js";
import {
  type EvoProvenancePassport,
  auditWriteTimeSafety,
  createEvoPassport,
} from "./evo_safety_guard.js";
import {
  type BeliefModel,
  type VersionDeltaEntry,
  appendVersionDelta,
  createInitialBelief,
  decayBeliefTowardPrior,
  evaluateBeliefInDomain,
  revertLastVersionDelta,
  updateBeliefWithEvidence,
} from "./evo_belief_model.js";

export type PlaybookSection =
  | "tool_strategies"
  | "failure_guardrails"
  | "code_snippets"
  | "domain_heuristics";

export type PlaybookStatus = "active" | "deprecated" | "quarantined";

export interface PlaybookBullet {
  id: string;
  workspaceRoot: string;
  section: PlaybookSection;
  precondition: string;
  content: string;
  codeSnippet: string;
  status: PlaybookStatus;
  scopeKey: PolicyScopeKey;
  provenance: EvoProvenancePassport;
  belief: BeliefModel;
  causalBeta: number | null;
  causalPValue: number | null;
  linkedIds: string[];
  versionLog: VersionDeltaEntry[];
  createdAt: number;
  updatedAt: number;
}

export type PlaybookDeltaOp =
  | {
      op: "ADD";
      section: PlaybookSection;
      content: string;
      precondition?: string;
      codeSnippet?: string;
      scopeKey?: PolicyScopeKey;
      trustTier?: TrustTier;
      taskDomain?: string;
      toolFamily?: string;
      globalScope?: boolean;
      sourceSessionId?: string;
      parentArtifactIds?: string[];
      adaptationDepth?: number;
      initialAlpha?: number;
      initialBeta?: number;
      linkedIds?: string[];
    }
  | {
      op: "INCREMENT_HELPFUL" | "INCREMENT_HARMFUL";
      bulletId: string;
      taskDomain?: string;
      weight?: number;
    }
  | {
      op: "REFINE";
      bulletId: string;
      newContent: string;
      newPrecondition?: string;
      reason?: string;
    }
  | {
      op: "DEPRECATE";
      bulletId: string;
      reason?: string;
    }
  | {
      op: "MERGE";
      sourceIds: string[];
      mergedContent: string;
      mergedPrecondition?: string;
      section?: PlaybookSection;
      reason?: string;
    }
  | {
      op: "REVERT";
      bulletId: string;
    };

export interface DeltaApplySummary {
  applied: number;
  deduplicated: number;
  blocked: number;
  blockedReasons: string[];
  affectedIds: string[];
}

export const PLAYBOOK_MARKER_START = "<!-- ovolve:playbook:start -->";
export const PLAYBOOK_MARKER_END = "<!-- ovolve:playbook:end -->";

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

function _queryAll(db: any, sql: string, params: unknown[] = []): any[] {
  if (!db) return [];
  if (typeof db.prepare === "function") return db.prepare(sql).all(...params);
  return db.execute(sql, params).fetchall();
}

function _queryOne(db: any, sql: string, params: unknown[] = []): any {
  if (!db) return null;
  if (typeof db.prepare === "function") return db.prepare(sql).get(...params) ?? null;
  return db.execute(sql, params).fetchone() ?? null;
}

function _runSql(db: any, sql: string, params: unknown[] = []): void {
  if (!db) return;
  if (typeof db.prepare === "function") {
    db.prepare(sql).run(...params);
  } else {
    db.execute(sql, params);
  }
}

function _commit(db: any): void {
  if (db && typeof db.commit === "function") db.commit();
}

function _safeJson<T>(raw: unknown, fallback: T): T {
  try {
    if (typeof raw === "string" && raw.trim()) return JSON.parse(raw) as T;
    if (raw && typeof raw === "object") return raw as T;
  } catch {
    // ignore
  }
  return fallback;
}

function _rowToBullet(row: any): PlaybookBullet {
  const ws = String(row.workspace_root || "");
  return {
    id: String(row.id),
    workspaceRoot: ws,
    section: (row.section || "tool_strategies") as PlaybookSection,
    precondition: String(row.precondition || "general"),
    content: String(row.content || ""),
    codeSnippet: String(row.code_snippet || ""),
    status: (row.status || "active") as PlaybookStatus,
    scopeKey: _safeJson<PolicyScopeKey>(
      row.policy_scope_json,
      createPolicyScopeKey({ workspaceRoot: ws }),
    ),
    provenance: _safeJson<EvoProvenancePassport>(
      row.provenance_json,
      createEvoPassport({ substrate: "playbook_bullet" }),
    ),
    belief: _safeJson<BeliefModel>(row.belief_json, createInitialBelief()),
    causalBeta: row.causal_beta === null || row.causal_beta === undefined ? null : Number(row.causal_beta),
    causalPValue:
      row.causal_p_value === null || row.causal_p_value === undefined ? null : Number(row.causal_p_value),
    linkedIds: _safeJson<string[]>(row.linked_ids_json, []),
    versionLog: _safeJson<VersionDeltaEntry[]>(row.version_log_json, []),
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  };
}

function _upsertBullet(db: any, b: PlaybookBullet): void {
  _runSql(
    db,
    `INSERT INTO evo_playbook_bullets (
      id, workspace_root, section, precondition, content, code_snippet, status,
      policy_scope_json, provenance_json, belief_json, causal_beta, causal_p_value,
      linked_ids_json, version_log_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      workspace_root=excluded.workspace_root,
      section=excluded.section,
      precondition=excluded.precondition,
      content=excluded.content,
      code_snippet=excluded.code_snippet,
      status=excluded.status,
      policy_scope_json=excluded.policy_scope_json,
      provenance_json=excluded.provenance_json,
      belief_json=excluded.belief_json,
      causal_beta=excluded.causal_beta,
      causal_p_value=excluded.causal_p_value,
      linked_ids_json=excluded.linked_ids_json,
      version_log_json=excluded.version_log_json,
      updated_at=excluded.updated_at`,
    [
      b.id,
      b.workspaceRoot,
      b.section,
      b.precondition,
      b.content,
      b.codeSnippet,
      b.status,
      JSON.stringify(b.scopeKey),
      JSON.stringify(b.provenance),
      JSON.stringify(b.belief),
      b.causalBeta,
      b.causalPValue,
      JSON.stringify([...new Set(b.linkedIds)]),
      JSON.stringify(b.versionLog),
      b.createdAt,
      b.updatedAt,
    ],
  );
}

export function listPlaybookBullets(
  storage: any,
  opts: { workspaceRoot?: string; includeInactive?: boolean; section?: PlaybookSection } = {},
): PlaybookBullet[] {
  const db = _getMemDb(storage);
  if (!db) return [];
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (opts.workspaceRoot) {
    clauses.push("(workspace_root=? OR workspace_root='' OR workspace_root='*')");
    params.push(opts.workspaceRoot);
  }
  if (!opts.includeInactive) {
    clauses.push("status='active'");
  }
  if (opts.section) {
    clauses.push("section=?");
    params.push(opts.section);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  try {
    const rows = _queryAll(
      db,
      `SELECT * FROM evo_playbook_bullets ${where} ORDER BY updated_at DESC`,
      params,
    );
    return rows.map(_rowToBullet);
  } catch {
    return [];
  }
}

export function applyPlaybookDeltas(
  existing: readonly PlaybookBullet[],
  deltas: readonly PlaybookDeltaOp[],
  opts: { workspaceRoot?: string; dedupeThreshold?: number; linkThreshold?: number } = {},
): { bullets: PlaybookBullet[]; summary: DeltaApplySummary } {
  const workspaceRoot = opts.workspaceRoot || "";
  const dedupeThreshold = opts.dedupeThreshold ?? 0.78;
  const linkThreshold = opts.linkThreshold ?? 0.18;
  const map = new Map<string, PlaybookBullet>();
  for (const b of existing) {
    map.set(b.id, {
      ...b,
      scopeKey: { ...b.scopeKey },
      provenance: { ...b.provenance, parentArtifactIds: [...b.provenance.parentArtifactIds], safetyFlags: [...b.provenance.safetyFlags] },
      belief: { ...b.belief, byDomain: { ...(b.belief.byDomain || {}) }, contestedWith: [...(b.belief.contestedWith || [])] },
      linkedIds: [...b.linkedIds],
      versionLog: [...b.versionLog],
    });
  }

  const summary: DeltaApplySummary = {
    applied: 0,
    deduplicated: 0,
    blocked: 0,
    blockedReasons: [],
    affectedIds: [],
  };

  for (const d of deltas) {
    const now = _nowSec();
    if (d.op === "ADD") {
      const content = String(d.content || "").trim();
      if (!content) continue;
      const safety = auditWriteTimeSafety(`${content}\n${d.codeSnippet || ""}`, {
        sourceTrustTier: d.trustTier || d.scopeKey?.trustTier || "standard",
        adaptationDepth: d.adaptationDepth ?? 0,
      });
      if (!safety.allowed) {
        summary.blocked += 1;
        summary.blockedReasons.push(...safety.reasons);
        continue;
      }

      const scopeKey =
        d.scopeKey ??
        createPolicyScopeKey({
          workspaceRoot,
          globalScope: d.globalScope,
          trustTier: d.trustTier,
          taskDomain: d.taskDomain,
          toolFamily: d.toolFamily,
        });

      // Semantic deduplication within same section & compatible workspace
      let duplicate: PlaybookBullet | null = null;
      for (const cur of map.values()) {
        if (cur.status !== "active" || cur.section !== d.section) continue;
        if (cur.scopeKey.workspaceHash !== scopeKey.workspaceHash) continue;
        const sim = computeOverlapSimilarity(cur.content, content);
        if (sim >= dedupeThreshold) {
          duplicate = cur;
          break;
        }
      }

      if (duplicate) {
        duplicate.belief = updateBeliefWithEvidence(duplicate.belief, {
          outcome: "helpful",
          taskDomain: scopeKey.taskDomain,
          weight: 0.5,
          now,
        });
        duplicate.updatedAt = now;
        summary.deduplicated += 1;
        summary.affectedIds.push(duplicate.id);
        continue;
      }

      const id = `pb_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
      const bullet: PlaybookBullet = {
        id,
        workspaceRoot: d.globalScope ? "*" : workspaceRoot,
        section: d.section,
        precondition: String(d.precondition || "general").trim() || "general",
        content,
        codeSnippet: String(d.codeSnippet || "").trim(),
        status: safety.quarantineRecommended ? "quarantined" : "active",
        scopeKey,
        provenance: createEvoPassport({
          substrate: "playbook_bullet",
          sourceSessionId: d.sourceSessionId || "",
          sourceTrustTier: scopeKey.trustTier,
          parentArtifactIds: d.parentArtifactIds || [],
          adaptationDepth: d.adaptationDepth ?? 0,
          safetyFlags: safety.flags,
          contaminationScore: safety.contaminationScore,
          createdAt: now,
        }),
        belief: createInitialBelief({
          priorAlpha: d.initialAlpha ?? 1.5,
          priorBeta: d.initialBeta ?? 1.5,
          now,
        }),
        causalBeta: null,
        causalPValue: null,
        linkedIds: [...new Set(d.linkedIds || [])],
        versionLog: [],
        createdAt: now,
        updatedAt: now,
      };

      // A-MEM bidirectional semantic linking with compatible active neighbors
      for (const peer of map.values()) {
        if (peer.status !== "active") continue;
        if (
          peer.scopeKey.workspaceHash !== "*" &&
          bullet.scopeKey.workspaceHash !== "*" &&
          peer.scopeKey.workspaceHash !== bullet.scopeKey.workspaceHash
        ) {
          continue;
        }
        const sim = computeOverlapSimilarity(peer.content, bullet.content);
        if (sim >= linkThreshold && sim < dedupeThreshold) {
          if (!bullet.linkedIds.includes(peer.id)) bullet.linkedIds.push(peer.id);
          if (!peer.linkedIds.includes(bullet.id)) {
            peer.linkedIds.push(bullet.id);
            peer.updatedAt = now;
            summary.affectedIds.push(peer.id);
          }
        }
      }

      map.set(id, bullet);
      summary.applied += 1;
      summary.affectedIds.push(id);
    } else if (d.op === "INCREMENT_HELPFUL" || d.op === "INCREMENT_HARMFUL") {
      const cur = map.get(d.bulletId);
      if (!cur) continue;
      cur.belief = updateBeliefWithEvidence(cur.belief, {
        outcome: d.op === "INCREMENT_HELPFUL" ? "helpful" : "harmful",
        taskDomain: d.taskDomain || cur.scopeKey.taskDomain,
        weight: d.weight ?? 1.0,
        now,
      });
      if (cur.belief.state === "refuted" && cur.status === "active") {
        cur.status = "deprecated";
      }
      cur.updatedAt = now;
      summary.applied += 1;
      summary.affectedIds.push(cur.id);
    } else if (d.op === "REFINE") {
      const cur = map.get(d.bulletId);
      if (!cur) continue;
      const safety = auditWriteTimeSafety(d.newContent, {
        sourceTrustTier: cur.scopeKey.trustTier,
        adaptationDepth: cur.provenance.adaptationDepth + 1,
      });
      if (!safety.allowed) {
        summary.blocked += 1;
        summary.blockedReasons.push(...safety.reasons);
        continue;
      }
      cur.versionLog = appendVersionDelta(
        cur.versionLog,
        cur.content,
        d.reason || "refined",
        cur.precondition,
      );
      cur.content = String(d.newContent).trim();
      if (d.newPrecondition !== undefined) {
        cur.precondition = String(d.newPrecondition).trim() || "general";
      }
      cur.provenance.adaptationDepth += 1;
      cur.updatedAt = now;
      summary.applied += 1;
      summary.affectedIds.push(cur.id);
    } else if (d.op === "DEPRECATE") {
      const cur = map.get(d.bulletId);
      if (!cur) continue;
      cur.versionLog = appendVersionDelta(
        cur.versionLog,
        cur.content,
        d.reason || "deprecated",
        cur.precondition,
      );
      cur.status = "deprecated";
      cur.updatedAt = now;
      summary.applied += 1;
      summary.affectedIds.push(cur.id);
    } else if (d.op === "MERGE") {
      const sources = d.sourceIds.map((id) => map.get(id)).filter((b): b is PlaybookBullet => Boolean(b));
      if (!sources.length) continue;
      const inheritedScope = intersectPolicyScopes(sources.map((s) => s.scopeKey));
      const maxDepth = Math.max(...sources.map((s) => s.provenance.adaptationDepth));
      const safety = auditWriteTimeSafety(d.mergedContent, {
        sourceTrustTier: inheritedScope.trustTier,
        adaptationDepth: maxDepth + 1,
      });
      if (!safety.allowed) {
        summary.blocked += 1;
        summary.blockedReasons.push(...safety.reasons);
        continue;
      }
      const id = `pb_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
      const combinedAlpha = sources.reduce((acc, s) => acc + Math.max(0, s.belief.alpha - 1.5), 1.5);
      const combinedBeta = sources.reduce((acc, s) => acc + Math.max(0, s.belief.beta - 1.5), 1.5);
      const merged: PlaybookBullet = {
        id,
        workspaceRoot: inheritedScope.workspaceHash === "*" ? "*" : workspaceRoot || sources[0]!.workspaceRoot,
        section: d.section || sources[0]!.section,
        precondition: String(d.mergedPrecondition || sources[0]!.precondition || "general"),
        content: String(d.mergedContent).trim(),
        codeSnippet: sources.find((s) => s.codeSnippet)?.codeSnippet || "",
        status: "active",
        scopeKey: inheritedScope,
        provenance: createEvoPassport({
          substrate: "playbook_bullet",
          sourceSessionId: sources[0]!.provenance.sourceSessionId,
          sourceTrustTier: inheritedScope.trustTier,
          parentArtifactIds: sources.map((s) => s.id),
          adaptationDepth: maxDepth + 1,
          safetyFlags: safety.flags,
          contaminationScore: safety.contaminationScore,
          createdAt: now,
        }),
        belief: createInitialBelief({
          priorAlpha: Number(combinedAlpha.toFixed(4)),
          priorBeta: Number(combinedBeta.toFixed(4)),
          now,
        }),
        causalBeta: null,
        causalPValue: null,
        linkedIds: [...new Set(sources.flatMap((s) => s.linkedIds).filter((lid) => !d.sourceIds.includes(lid)))],
        versionLog: [],
        createdAt: now,
        updatedAt: now,
      };
      for (const s of sources) {
        s.status = "deprecated";
        s.updatedAt = now;
        summary.affectedIds.push(s.id);
      }
      map.set(id, merged);
      summary.applied += 1;
      summary.affectedIds.push(id);
    } else if (d.op === "REVERT") {
      const cur = map.get(d.bulletId);
      if (!cur) continue;
      const rev = revertLastVersionDelta(cur.versionLog);
      if (!rev.reverted || !rev.content) continue;
      cur.content = rev.content;
      if (rev.precondition) cur.precondition = rev.precondition;
      cur.versionLog = rev.remainingLog;
      if (cur.status === "deprecated") cur.status = "active";
      cur.updatedAt = now;
      summary.applied += 1;
      summary.affectedIds.push(cur.id);
    }
  }

  return {
    bullets: [...map.values()],
    summary: { ...summary, affectedIds: [...new Set(summary.affectedIds)] },
  };
}

export function applyAndPersistPlaybookDeltas(
  storage: any,
  deltas: readonly PlaybookDeltaOp[],
  opts: { workspaceRoot?: string; dedupeThreshold?: number } = {},
): DeltaApplySummary {
  const db = _getMemDb(storage);
  if (!db) {
    return { applied: 0, deduplicated: 0, blocked: 0, blockedReasons: ["no_memory_db"], affectedIds: [] };
  }
  const existing = listPlaybookBullets(storage, { includeInactive: true });
  const { bullets, summary } = applyPlaybookDeltas(existing, deltas, opts);
  const byId = new Map(bullets.map((b) => [b.id, b]));
  for (const id of summary.affectedIds) {
    const b = byId.get(id);
    if (b) _upsertBullet(db, b);
  }
  _commit(db);
  return summary;
}

export function updatePlaybookCausalStats(
  storage: any,
  updates: Array<{ bulletId: string; causalBeta: number; causalPValue: number }>,
): number {
  const db = _getMemDb(storage);
  if (!db || !updates.length) return 0;
  let updated = 0;
  const now = _nowSec();
  for (const u of updates) {
    try {
      _runSql(
        db,
        "UPDATE evo_playbook_bullets SET causal_beta=?, causal_p_value=?, updated_at=? WHERE id=?",
        [u.causalBeta, u.causalPValue, now, u.bulletId],
      );
      updated += 1;
    } catch {
      // ignore
    }
  }
  _commit(db);
  return updated;
}

function _getActiveRbcArm(storage: any, workspaceRoot: string): string {
  const db = _getMemDb(storage);
  if (!db) return "curated";
  try {
    const row = _queryOne(db, "SELECT value_json FROM evo_kv WHERE key=?", [
      `rbc_active_arm:${workspaceRoot || "*"}`,
    ]);
    if (!row) return "curated";
    const parsed = _safeJson<{ arm?: string }>(row.value_json, {});
    return parsed.arm || "curated";
  } catch {
    return "curated";
  }
}

export interface PlaybookSelectionResult {
  selected: PlaybookBullet[];
  abstainedIds: string[];
  contestedPairs: Array<{ aId: string; bId: string; similarity: number; reason: string }>;
  skippedByEmptyArmFallback: boolean;
  estimatedTokens: number;
}

/**
 * Policy-Key Pre-Ranking Filter -> BEAM LCB + Overlap Scoring -> Collision Abstention -> Budget Cap.
 */
export function selectPlaybookForContext(
  storage: any,
  query: string,
  ctx: RetrievalScopeContext & { maxBullets?: number; maxTokens?: number; ignoreEmptyArm?: boolean } = {},
): PlaybookSelectionResult {
  const activeArm = ctx.ignoreEmptyArm ? "curated" : _getActiveRbcArm(storage, ctx.workspaceRoot || "");
  const all = listPlaybookBullets(storage, { workspaceRoot: ctx.workspaceRoot, includeInactive: false });
  const live = all.filter((b) => !b.provenance.revoked && b.belief.state !== "refuted");

  // 1. HARD PRE-RANKING POLICY-KEY CONFINEMENT (arXiv:2612.07857)
  const { admitted } = filterByPolicyScope(live, ctx);

  // If RBC 3-arm competition proved the empty baseline outperforms the playbook,
  // abstain from general bullets and only allow battle-tested critical failure guardrails.
  const pool =
    activeArm === "empty"
      ? admitted.filter(
          (b) =>
            b.section === "failure_guardrails" &&
            evaluateBeliefInDomain(b.belief, ctx.taskDomain).lcb >= 0.78,
        )
      : admitted;

  const taskDomain = ctx.taskDomain || "general";
  const scored = pool.map((b) => {
    const sim = query ? computeQueryMatchScore(query, `${b.precondition} ${b.content}`) : 0.15;
    const beliefEval = evaluateBeliefInDomain(b.belief, taskDomain);
    const causalBonus =
      b.causalBeta !== null && b.causalBeta > 0
        ? Math.min(0.25, b.causalBeta * 0.4)
        : b.causalBeta !== null && b.causalBeta < -0.1
          ? -0.35
          : 0;
    const score = Number((0.45 * sim + 0.55 * beliefEval.lcb + causalBonus).toFixed(4));
    return {
      id: b.id,
      content: b.content,
      precondition: b.precondition,
      scopeKey: b.scopeKey,
      score,
      bullet: b,
    };
  });

  scored.sort((a, b) => b.score - a.score);

  // 2. RETRIEVAL COLLISION DISAMBIGUATION (arXiv:2610.25858)
  const maxBullets = ctx.maxBullets ?? 8;
  const maxTokens = ctx.maxTokens ?? 700;
  const collision = resolveRetrievalCollisions(scored, { maxSelected: maxBullets * 2 });

  // 3. Token budget trim (approx 1 token ≈ 3.2 chars for mixed zh/en)
  const selected: PlaybookBullet[] = [];
  let estTokens = 0;
  for (const item of collision.selected) {
    if (selected.length >= maxBullets) break;
    const t = Math.ceil((item.bullet.content.length + item.bullet.precondition.length + 24) / 3.2);
    if (selected.length > 0 && estTokens + t > maxTokens) continue;
    selected.push(item.bullet);
    estTokens += t;
  }

  return {
    selected,
    abstainedIds: collision.abstainedIds,
    contestedPairs: collision.contestedPairs,
    skippedByEmptyArmFallback: activeArm === "empty" && selected.length === 0 && admitted.length > 0,
    estimatedTokens: estTokens,
  };
}

/**
 * Formats selected Playbook bullets for user-side `<system-reminder>` injection (never System Prompt).
 */
export function formatPlaybookReminderBlock(bullets: readonly PlaybookBullet[]): string {
  if (!bullets.length) return "";
  const lines = ["[已验证工作区习惯与防坑手册]"];
  for (const b of bullets) {
    const pre = b.precondition && b.precondition !== "general" ? `[${b.precondition}] ` : "";
    lines.push(`- (${b.section}) ${pre}${b.content}`);
  }
  return lines.join("\n");
}

/**
 * Renders a controlled marker block inside `AGENTS.md` without touching any user-authored prose.
 */
export function renderPlaybookControlledBlock(
  existingFileText: string,
  bullets: readonly PlaybookBullet[],
): string {
  const active = bullets.filter((b) => b.status === "active" && !b.provenance.revoked);
  const grouped: Record<PlaybookSection, PlaybookBullet[]> = {
    tool_strategies: [],
    failure_guardrails: [],
    code_snippets: [],
    domain_heuristics: [],
  };
  for (const b of active) {
    if (grouped[b.section]) grouped[b.section].push(b);
  }

  const sectionLabels: Record<PlaybookSection, string> = {
    tool_strategies: "### Tool Strategies",
    failure_guardrails: "### Failure Guardrails",
    code_snippets: "### Reusable Snippets",
    domain_heuristics: "### Domain Heuristics",
  };

  const body: string[] = [PLAYBOOK_MARKER_START, "## Learned Playbook (Managed by Ovolve Evo-X)"];
  for (const sec of Object.keys(sectionLabels) as PlaybookSection[]) {
    const list = grouped[sec];
    if (!list.length) continue;
    body.push("", sectionLabels[sec]);
    for (const b of list) {
      const pre = b.precondition && b.precondition !== "general" ? `**When ${b.precondition}:** ` : "";
      body.push(`- ${pre}${b.content}`);
    }
  }
  body.push(PLAYBOOK_MARKER_END);
  const block = body.join("\n");

  const startIdx = existingFileText.indexOf(PLAYBOOK_MARKER_START);
  const endIdx = existingFileText.indexOf(PLAYBOOK_MARKER_END);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = existingFileText.slice(0, startIdx).replace(/\s*$/, "");
    const after = existingFileText.slice(endIdx + PLAYBOOK_MARKER_END.length).replace(/^\s*/, "");
    return [before, block, after].filter(Boolean).join("\n\n") + "\n";
  }
  const trimmed = existingFileText.replace(/\s*$/, "");
  return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
}

export function decayPlaybookBeliefs(storage: any, halfLifeDays = 60): number {
  const db = _getMemDb(storage);
  if (!db) return 0;
  const bullets = listPlaybookBullets(storage, { includeInactive: false });
  const now = _nowSec();
  let updated = 0;
  for (const b of bullets) {
    const ageDays = Math.max(0, (now - (b.belief.lastEvidenceAt || b.updatedAt || now)) / 86400);
    if (ageDays < 7) continue;
    b.belief = decayBeliefTowardPrior(b.belief, ageDays, halfLifeDays);
    b.updatedAt = now;
    _upsertBullet(db, b);
    updated += 1;
  }
  if (updated > 0) _commit(db);
  return updated;
}
