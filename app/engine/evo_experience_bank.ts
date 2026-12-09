/**
 * evo_experience_bank.ts — S-Code Verified Repair Experiences + ReasoningBank Dual-Polarity Bank.
 *
 * Grounded in:
 * - S-Code: "S-Code: Mastering Code Generation with Self-Evolving Verified Repair Experiences"
 *   (arXiv:2612.07455, Dec 2026)
 * - ReasoningBank: "ReasoningBank: Scaling Agent Self-Evolving with Reasoning Memory"
 *   (arXiv:2509.25140, Sep 2025)
 * - Policy-Key Confinement (arXiv:2612.07857) + SAVER / EVOMAL (arXiv:2610.00093, arXiv:2608.25776)
 * - BEAM Bayesian Beliefs (arXiv:2610.25119)
 *
 * Two complementary high-signal experience capture engines:
 * 1. S-Code Red -> Edit -> Green Tracker: watches real tool execution sequences for a failing
 *    test/build/lint command (Red), followed by file edits (Edit), followed by the matching check
 *    passing (Green), and automatically distills a high-confidence Verified Repair Experience.
 * 2. ReasoningBank Dual-Polarity Contrastive Distillation: distills both positive strategies from
 *    successful trajectories and failure guardrails from failed trajectories, linked via
 *    `contrastPairId` so the agent learns both what works and what traps to avoid.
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
  resolveRetrievalCollisions,
} from "./evo_policy_scope.js";
import {
  type EvoProvenancePassport,
  auditWriteTimeSafety,
  createEvoPassport,
} from "./evo_safety_guard.js";
import {
  type BeliefModel,
  createInitialBelief,
  decayBeliefTowardPrior,
  evaluateBeliefInDomain,
  updateBeliefWithEvidence,
} from "./evo_belief_model.js";

export type ExperienceKind = "verified_repair" | "reasoning_strategy";
export type ExperiencePolarity = "positive_strategy" | "failure_guardrail";
export type ExperienceStatus = "active" | "deprecated" | "quarantined";

export interface EvoExperienceItem {
  id: string;
  workspaceRoot: string;
  kind: ExperienceKind;
  title: string;
  description: string;
  strategyContent: string;
  polarity: ExperiencePolarity;
  symptomSignature: string;
  verifyCommand: string;
  preconditions: string[];
  sourceTraceIds: string[];
  contrastPairId: string;
  status: ExperienceStatus;
  scopeKey: PolicyScopeKey;
  provenance: EvoProvenancePassport;
  belief: BeliefModel;
  linkedIds: string[];
  createdAt: number;
  updatedAt: number;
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

function _queryAll(db: any, sql: string, params: unknown[] = []): any[] {
  if (!db) return [];
  if (typeof db.prepare === "function") return db.prepare(sql).all(...params);
  return db.execute(sql, params).fetchall();
}

function _runSql(db: any, sql: string, params: unknown[] = []): void {
  if (!db) return;
  if (typeof db.prepare === "function") db.prepare(sql).run(...params);
  else db.execute(sql, params);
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

function _rowToExperience(row: any): EvoExperienceItem {
  const ws = String(row.workspace_root || "");
  return {
    id: String(row.id),
    workspaceRoot: ws,
    kind: (row.kind || "reasoning_strategy") as ExperienceKind,
    title: String(row.title || ""),
    description: String(row.description || ""),
    strategyContent: String(row.strategy_content || ""),
    polarity: (row.polarity || "positive_strategy") as ExperiencePolarity,
    symptomSignature: String(row.symptom_signature || ""),
    verifyCommand: String(row.verify_command || ""),
    preconditions: _safeJson<string[]>(row.preconditions_json, []),
    sourceTraceIds: _safeJson<string[]>(row.source_trace_ids_json, []),
    contrastPairId: String(row.contrast_pair_id || ""),
    status: (row.status || "active") as ExperienceStatus,
    scopeKey: _safeJson<PolicyScopeKey>(
      row.policy_scope_json,
      createPolicyScopeKey({ workspaceRoot: ws }),
    ),
    provenance: _safeJson<EvoProvenancePassport>(
      row.provenance_json,
      createEvoPassport({ substrate: "reasoning_item" }),
    ),
    belief: _safeJson<BeliefModel>(row.belief_json, createInitialBelief()),
    linkedIds: _safeJson<string[]>(row.linked_ids_json, []),
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  };
}

export function upsertExperienceItem(
  storage: any,
  item: EvoExperienceItem,
): { saved: boolean; blocked: boolean; reasons: string[] } {
  const db = _getMemDb(storage);
  if (!db) return { saved: false, blocked: false, reasons: ["no_memory_db"] };

  const safety = auditWriteTimeSafety(
    `${item.title}\n${item.description}\n${item.strategyContent}\n${item.verifyCommand}`,
    {
      sourceTrustTier: item.scopeKey.trustTier,
      adaptationDepth: item.provenance.adaptationDepth,
    },
  );
  if (!safety.allowed) {
    return { saved: false, blocked: true, reasons: safety.reasons };
  }

  const finalItem: EvoExperienceItem = {
    ...item,
    status: safety.quarantineRecommended ? "quarantined" : item.status,
    provenance: {
      ...item.provenance,
      safetyFlags: [...new Set([...item.provenance.safetyFlags, ...safety.flags])],
      contaminationScore: Math.max(item.provenance.contaminationScore, safety.contaminationScore),
    },
    updatedAt: item.updatedAt || _nowSec(),
  };

  _runSql(
    db,
    `INSERT INTO evo_experience_items (
      id, workspace_root, kind, title, description, strategy_content, polarity,
      symptom_signature, verify_command, preconditions_json, source_trace_ids_json,
      contrast_pair_id, status, policy_scope_json, provenance_json, belief_json,
      linked_ids_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      title=excluded.title,
      description=excluded.description,
      strategy_content=excluded.strategy_content,
      polarity=excluded.polarity,
      symptom_signature=excluded.symptom_signature,
      verify_command=excluded.verify_command,
      preconditions_json=excluded.preconditions_json,
      source_trace_ids_json=excluded.source_trace_ids_json,
      contrast_pair_id=excluded.contrast_pair_id,
      status=excluded.status,
      policy_scope_json=excluded.policy_scope_json,
      provenance_json=excluded.provenance_json,
      belief_json=excluded.belief_json,
      linked_ids_json=excluded.linked_ids_json,
      updated_at=excluded.updated_at`,
    [
      finalItem.id,
      finalItem.workspaceRoot,
      finalItem.kind,
      finalItem.title,
      finalItem.description,
      finalItem.strategyContent,
      finalItem.polarity,
      finalItem.symptomSignature,
      finalItem.verifyCommand,
      JSON.stringify(finalItem.preconditions),
      JSON.stringify(finalItem.sourceTraceIds),
      finalItem.contrastPairId,
      finalItem.status,
      JSON.stringify(finalItem.scopeKey),
      JSON.stringify(finalItem.provenance),
      JSON.stringify(finalItem.belief),
      JSON.stringify([...new Set(finalItem.linkedIds)]),
      finalItem.createdAt,
      finalItem.updatedAt,
    ],
  );
  _commit(db);
  return { saved: true, blocked: false, reasons: [] };
}

export function listExperienceItems(
  storage: any,
  opts: { workspaceRoot?: string; kind?: ExperienceKind; includeInactive?: boolean } = {},
): EvoExperienceItem[] {
  const db = _getMemDb(storage);
  if (!db) return [];
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (opts.workspaceRoot) {
    clauses.push("(workspace_root=? OR workspace_root='' OR workspace_root='*')");
    params.push(opts.workspaceRoot);
  }
  if (opts.kind) {
    clauses.push("kind=?");
    params.push(opts.kind);
  }
  if (!opts.includeInactive) {
    clauses.push("status='active'");
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  try {
    return _queryAll(
      db,
      `SELECT * FROM evo_experience_items ${where} ORDER BY updated_at DESC`,
      params,
    ).map(_rowToExperience);
  } catch {
    return [];
  }
}

export function recordExperienceOutcome(
  storage: any,
  experienceId: string,
  outcome: "helpful" | "harmful" | "neutral",
  opts: { taskDomain?: string; weight?: number } = {},
): EvoExperienceItem | null {
  const db = _getMemDb(storage);
  if (!db) return null;
  const rows = _queryAll(db, "SELECT * FROM evo_experience_items WHERE id=?", [experienceId]);
  if (!rows.length) return null;
  const item = _rowToExperience(rows[0]);
  const now = _nowSec();
  item.belief = updateBeliefWithEvidence(item.belief, {
    outcome,
    taskDomain: opts.taskDomain || item.scopeKey.taskDomain,
    weight: opts.weight ?? 1.0,
    now,
  });
  if (item.belief.state === "refuted" && item.status === "active") {
    item.status = "deprecated";
  }
  item.updatedAt = now;
  upsertExperienceItem(storage, item);
  return item;
}

// ---------------------------------------------------------------------------
// 1. S-Code Red -> Edit -> Green Verified Repair Experience Tracker
// ---------------------------------------------------------------------------

const VERIFY_CMD_RE =
  /\b(?:vitest|jest|pytest|mocha|cargo\s+test|go\s+test|npm\s+test|pnpm\s+test|tsc\b|eslint|ruff|mypy|flake8|npm\s+run\s+(?:build|test|lint|check|typecheck)|pnpm\s+(?:build|test|lint|check|typecheck)|build|compile)\b/i;

const EDIT_TOOL_RE = /(?:write|edit|patch|replace|create_file|multi_replace|apply_diff|save_file)/i;
const SHELL_TOOL_RE = /(?:shell|exec|bash|command|terminal|run_command|powershell)/i;

function normalizeCheckCommand(cmd: string): string {
  return String(cmd || "")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/['"`]/g, "")
    .toLowerCase();
}

function extractErrorSignature(errorText: string): string {
  const lines = String(errorText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const hit =
    lines.find((l) => /(?:error|exception|failed|cannot find|ts\d{4}|syntaxerror|typeerror|assertionerror)/i.test(l)) ||
    lines[0] ||
    "verification_failure";
  return hit
    .replace(/[A-Za-z]:\\[^\s:]+/g, "<path>")
    .replace(/\/[^\s:]+\.[a-z0-9]+/gi, "<path>")
    .replace(/\b\d+\b/g, "N")
    .slice(0, 140);
}

function inferTaskDomainFromCommand(cmd: string, editedFiles: string[]): string {
  const joined = `${cmd} ${editedFiles.join(" ")}`.toLowerCase();
  if (/\.(?:ts|tsx|js|jsx)\b|vitest|tsc|eslint|pnpm|npm/.test(joined)) return "typescript";
  if (/\.py\b|pytest|mypy|ruff|python/.test(joined)) return "python";
  if (/\.rs\b|cargo/.test(joined)) return "rust";
  if (/\.go\b|go\s+test/.test(joined)) return "go";
  return "general";
}

interface PendingRedState {
  command: string;
  normalizedCommand: string;
  errorSignature: string;
  errorExcerpt: string;
  failedAt: number;
  editedFiles: Set<string>;
  editNotes: string[];
}

export class VerifiedRepairTracker {
  private pendingReds = new Map<string, PendingRedState>();

  observeToolEvent(opts: {
    toolName: string;
    args?: Record<string, any>;
    ok: boolean;
    output?: string;
    error?: string;
    storage?: any;
    workspaceRoot?: string;
    sessionId?: string;
    trustTier?: TrustTier;
  }): EvoExperienceItem | null {
    const tool = String(opts.toolName || "").toLowerCase();
    const args = opts.args || {};

    // Track file edits against all currently open failing checks
    if (EDIT_TOOL_RE.test(tool) && opts.ok) {
      const targetPath = String(
        args.path || args.file_path || args.filePath || args.target_file || args.TargetFile || "",
      ).trim();
      if (targetPath && this.pendingReds.size > 0) {
        for (const red of this.pendingReds.values()) {
          red.editedFiles.add(targetPath);
          if (red.editNotes.length < 4) {
            red.editNotes.push(`${tool}:${targetPath}`);
          }
        }
      }
      return null;
    }

    // Track verification shell commands
    if (!SHELL_TOOL_RE.test(tool)) return null;
    const rawCmd = String(args.command || args.cmd || args.CommandLine || "").trim();
    if (!rawCmd || !VERIFY_CMD_RE.test(rawCmd)) return null;

    const normCmd = normalizeCheckCommand(rawCmd);
    const now = _nowSec();

    if (!opts.ok) {
      const combinedErr = String(opts.error || opts.output || "").trim();
      this.pendingReds.set(normCmd, {
        command: rawCmd.slice(0, 200),
        normalizedCommand: normCmd,
        errorSignature: extractErrorSignature(combinedErr),
        errorExcerpt: combinedErr.slice(0, 260),
        failedAt: now,
        editedFiles: new Set<string>(),
        editNotes: [],
      });
      return null;
    }

    // Green! Check whether we had a matching Red with at least one intermediate Edit.
    let matchedRed = this.pendingReds.get(normCmd);
    if (!matchedRed) {
      // Allow slight argument variations sharing the same base verification binary (e.g. vitest run ...)
      const base = normCmd.split(" ").slice(0, 2).join(" ");
      for (const candidate of this.pendingReds.values()) {
        if (candidate.normalizedCommand.startsWith(base) && candidate.editedFiles.size > 0) {
          matchedRed = candidate;
          break;
        }
      }
    }

    if (!matchedRed || matchedRed.editedFiles.size === 0) {
      if (matchedRed) this.pendingReds.delete(matchedRed.normalizedCommand);
      return null;
    }

    this.pendingReds.delete(matchedRed.normalizedCommand);
    const files = [...matchedRed.editedFiles];
    const domain = inferTaskDomainFromCommand(matchedRed.command, files);
    const shortFiles = files
      .slice(0, 4)
      .map((f) => f.replace(/\\/g, "/").split("/").slice(-2).join("/"));

    const item: EvoExperienceItem = {
      id: `vrep_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
      workspaceRoot: opts.workspaceRoot || "",
      kind: "verified_repair",
      title: `已验证修复：${matchedRed.errorSignature.slice(0, 64)}`,
      description: `在执行 \`${matchedRed.command}\` 失败后，通过修改 ${shortFiles.join("、")} 再次验证通过。`,
      strategyContent: [
        `触发报错特征：${matchedRed.errorSignature}`,
        `有效修复位置：${shortFiles.join(", ")}`,
        `验证命令：${matchedRed.command}`,
      ].join("\n"),
      polarity: "positive_strategy",
      symptomSignature: matchedRed.errorSignature,
      verifyCommand: matchedRed.command,
      preconditions: [domain, matchedRed.errorSignature.slice(0, 64)],
      sourceTraceIds: opts.sessionId ? [opts.sessionId] : [],
      contrastPairId: "",
      status: "active",
      scopeKey: createPolicyScopeKey({
        workspaceRoot: opts.workspaceRoot,
        trustTier: opts.trustTier || "standard",
        taskDomain: domain,
        toolFamily: "shell",
      }),
      provenance: createEvoPassport({
        substrate: "verified_repair",
        sourceSessionId: opts.sessionId || "",
        sourceTrustTier: opts.trustTier || "standard",
        createdAt: now,
      }),
      // S-Code verified repairs start already supported by physical Red->Edit->Green proof!
      belief: createInitialBelief({
        initialState: "supported",
        priorAlpha: 3.0,
        priorBeta: 1.0,
        now,
      }),
      linkedIds: [],
      createdAt: now,
      updatedAt: now,
    };

    if (opts.storage) {
      const res = upsertExperienceItem(opts.storage, item);
      if (!res.saved) return null;
    }
    return item;
  }

  get pendingCount(): number {
    return this.pendingReds.size;
  }

  clear(): void {
    this.pendingReds.clear();
  }
}

const _sessionRepairTrackers = new Map<string, VerifiedRepairTracker>();

export function getVerifiedRepairTracker(sessionId: string): VerifiedRepairTracker {
  const key = sessionId || "_default";
  let tracker = _sessionRepairTrackers.get(key);
  if (!tracker) {
    tracker = new VerifiedRepairTracker();
    _sessionRepairTrackers.set(key, tracker);
    if (_sessionRepairTrackers.size > 64) {
      const oldest = _sessionRepairTrackers.keys().next().value;
      if (oldest) _sessionRepairTrackers.delete(oldest);
    }
  }
  return tracker;
}

// ---------------------------------------------------------------------------
// 2. ReasoningBank Dual-Polarity Contrastive Distillation (arXiv:2509.25140)
// ---------------------------------------------------------------------------

export interface TrajectoryEpisodeSummary {
  traceId: string;
  sessionId?: string;
  taskTitle: string;
  taskDomain?: string;
  toolFamily?: string;
  succeeded: boolean;
  keyAction: string;
  failureLesson?: string;
  precondition?: string;
  trustTier?: TrustTier;
}

export function extractContrastiveStrategies(
  storage: any,
  episodes: readonly TrajectoryEpisodeSummary[],
  opts: { workspaceRoot?: string } = {},
): { created: EvoExperienceItem[]; blocked: number } {
  const created: EvoExperienceItem[] = [];
  let blocked = 0;
  const now = _nowSec();

  // Pair episodes that share domain or overlapping task title into positive + guardrail contrasts
  const successes = episodes.filter((e) => e.succeeded && e.keyAction.trim());
  const failures = episodes.filter((e) => !e.succeeded && (e.failureLesson || e.keyAction).trim());

  const pairedFailureIds = new Set<string>();

  for (const s of successes) {
    const matchFail = failures.find(
      (f) =>
        !pairedFailureIds.has(f.traceId) &&
        ((f.taskDomain && s.taskDomain && f.taskDomain === s.taskDomain) ||
          computeOverlapSimilarity(f.taskTitle, s.taskTitle) >= 0.25),
    );
    const contrastPairId = matchFail
      ? `pair_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`
      : "";

    const posId = `rb_pos_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const negId = matchFail ? `rb_neg_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}` : "";

    const posItem: EvoExperienceItem = {
      id: posId,
      workspaceRoot: opts.workspaceRoot || "",
      kind: "reasoning_strategy",
      title: `成功策略：${s.taskTitle.slice(0, 56)}`,
      description: `总结自成功轨迹 ${s.traceId}`,
      strategyContent: s.keyAction.trim(),
      polarity: "positive_strategy",
      symptomSignature: "",
      verifyCommand: "",
      preconditions: [s.precondition || s.taskDomain || "general"],
      sourceTraceIds: [s.traceId],
      contrastPairId,
      status: "active",
      scopeKey: createPolicyScopeKey({
        workspaceRoot: opts.workspaceRoot,
        trustTier: s.trustTier || "standard",
        taskDomain: s.taskDomain || "general",
        toolFamily: s.toolFamily || "any",
      }),
      provenance: createEvoPassport({
        substrate: "reasoning_item",
        sourceSessionId: s.sessionId || s.traceId,
        sourceTrustTier: s.trustTier || "standard",
        createdAt: now,
      }),
      belief: createInitialBelief({ priorAlpha: 2.0, priorBeta: 1.5, now }),
      linkedIds: negId ? [negId] : [],
      createdAt: now,
      updatedAt: now,
    };

    const resPos = upsertExperienceItem(storage, posItem);
    if (resPos.saved) created.push(posItem);
    else if (resPos.blocked) blocked += 1;

    if (matchFail && negId) {
      pairedFailureIds.add(matchFail.traceId);
      const negItem: EvoExperienceItem = {
        id: negId,
        workspaceRoot: opts.workspaceRoot || "",
        kind: "reasoning_strategy",
        title: `避坑边界：${matchFail.taskTitle.slice(0, 56)}`,
        description: `总结自失败轨迹 ${matchFail.traceId}`,
        strategyContent: String(matchFail.failureLesson || matchFail.keyAction).trim(),
        polarity: "failure_guardrail",
        symptomSignature: extractErrorSignature(matchFail.failureLesson || matchFail.keyAction),
        verifyCommand: "",
        preconditions: [matchFail.precondition || matchFail.taskDomain || "general"],
        sourceTraceIds: [matchFail.traceId],
        contrastPairId,
        status: "active",
        scopeKey: createPolicyScopeKey({
          workspaceRoot: opts.workspaceRoot,
          trustTier: matchFail.trustTier || "standard",
          taskDomain: matchFail.taskDomain || "general",
          toolFamily: matchFail.toolFamily || "any",
        }),
        provenance: createEvoPassport({
          substrate: "reasoning_item",
          sourceSessionId: matchFail.sessionId || matchFail.traceId,
          sourceTrustTier: matchFail.trustTier || "standard",
          createdAt: now,
        }),
        belief: createInitialBelief({ priorAlpha: 2.0, priorBeta: 1.5, now }),
        linkedIds: [posId],
        createdAt: now,
        updatedAt: now,
      };
      const resNeg = upsertExperienceItem(storage, negItem);
      if (resNeg.saved) created.push(negItem);
      else if (resNeg.blocked) blocked += 1;
    }
  }

  // Remaining unpaired failures still yield valuable failure guardrails
  for (const f of failures) {
    if (pairedFailureIds.has(f.traceId)) continue;
    const negItem: EvoExperienceItem = {
      id: `rb_neg_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`,
      workspaceRoot: opts.workspaceRoot || "",
      kind: "reasoning_strategy",
      title: `避坑边界：${f.taskTitle.slice(0, 56)}`,
      description: `总结自失败轨迹 ${f.traceId}`,
      strategyContent: String(f.failureLesson || f.keyAction).trim(),
      polarity: "failure_guardrail",
      symptomSignature: extractErrorSignature(f.failureLesson || f.keyAction),
      verifyCommand: "",
      preconditions: [f.precondition || f.taskDomain || "general"],
      sourceTraceIds: [f.traceId],
      contrastPairId: "",
      status: "active",
      scopeKey: createPolicyScopeKey({
        workspaceRoot: opts.workspaceRoot,
        trustTier: f.trustTier || "standard",
        taskDomain: f.taskDomain || "general",
        toolFamily: f.toolFamily || "any",
      }),
      provenance: createEvoPassport({
        substrate: "reasoning_item",
        sourceSessionId: f.sessionId || f.traceId,
        sourceTrustTier: f.trustTier || "standard",
        createdAt: now,
      }),
      belief: createInitialBelief({ priorAlpha: 2.0, priorBeta: 1.5, now }),
      linkedIds: [],
      createdAt: now,
      updatedAt: now,
    };
    const res = upsertExperienceItem(storage, negItem);
    if (res.saved) created.push(negItem);
    else if (res.blocked) blocked += 1;
  }

  return { created, blocked };
}

// ---------------------------------------------------------------------------
// 3. Scoped, Collision-Safe Experience Retrieval & Formatting
// ---------------------------------------------------------------------------

export function retrieveExperiencesForContext(
  storage: any,
  query: string,
  ctx: RetrievalScopeContext & { maxItems?: number; maxTokens?: number } = {},
): {
  selected: EvoExperienceItem[];
  abstainedIds: string[];
  estimatedTokens: number;
} {
  const all = listExperienceItems(storage, { workspaceRoot: ctx.workspaceRoot, includeInactive: false });
  const live = all.filter((e) => !e.provenance.revoked && e.belief.state !== "refuted");

  // 1. HARD PRE-RANKING POLICY-KEY FILTER
  const { admitted } = filterByPolicyScope(live, ctx);

  const taskDomain = ctx.taskDomain || "general";
  const scored = admitted.map((e) => {
    const text = `${e.title} ${e.symptomSignature} ${e.strategyContent}`;
    const sim = query ? computeQueryMatchScore(query, text) : 0.12;
    const beliefEval = evaluateBeliefInDomain(e.belief, taskDomain);
    const kindBoost = e.kind === "verified_repair" ? 0.12 : 0;
    const score = Number((0.5 * sim + 0.5 * beliefEval.lcb + kindBoost).toFixed(4));
    return {
      id: e.id,
      content: e.strategyContent,
      precondition: e.preconditions[0] || "general",
      polarity: e.polarity,
      contrastPairId: e.contrastPairId || undefined,
      scopeKey: e.scopeKey,
      score,
      item: e,
    };
  });

  scored.sort((a, b) => b.score - a.score);

  // 2. Collision guard
  const maxItems = ctx.maxItems ?? 4;
  const maxTokens = ctx.maxTokens ?? 420;
  const collision = resolveRetrievalCollisions(scored, { maxSelected: maxItems * 2 });

  const selected: EvoExperienceItem[] = [];
  let estTokens = 0;
  for (const cand of collision.selected) {
    if (selected.length >= maxItems) break;
    if (query && cand.score < 0.22 && cand.item.kind !== "verified_repair") continue;
    const t = Math.ceil((cand.item.title.length + cand.item.strategyContent.length + 20) / 3.2);
    if (selected.length > 0 && estTokens + t > maxTokens) continue;
    selected.push(cand.item);
    estTokens += t;
  }

  return {
    selected,
    abstainedIds: collision.abstainedIds,
    estimatedTokens: estTokens,
  };
}

export function formatExperienceReminderBlock(items: readonly EvoExperienceItem[]): string {
  if (!items.length) return "";
  const lines = ["[已验证修复经验与推理策略]"];
  for (const item of items) {
    const tag =
      item.kind === "verified_repair"
        ? "已验证修复"
        : item.polarity === "failure_guardrail"
          ? "避坑边界"
          : "有效策略";
    const compact = item.strategyContent.replace(/\s*\n\s*/g, " | ").slice(0, 220);
    lines.push(`- (${tag}) ${item.title}: ${compact}`);
  }
  return lines.join("\n");
}

export function decayExperienceBeliefs(storage: any, halfLifeDays = 60): number {
  const db = _getMemDb(storage);
  if (!db) return 0;
  const items = listExperienceItems(storage, { includeInactive: false });
  const now = _nowSec();
  let updated = 0;
  for (const item of items) {
    const ageDays = Math.max(0, (now - (item.belief.lastEvidenceAt || item.updatedAt || now)) / 86400);
    if (ageDays < 7) continue;
    item.belief = decayBeliefTowardPrior(item.belief, ageDays, halfLifeDays);
    item.updatedAt = now;
    upsertExperienceItem(storage, item);
    updated += 1;
  }
  return updated;
}
